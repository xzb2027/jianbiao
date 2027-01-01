#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::fs;
use std::path::{Path, PathBuf};
use serde::{Serialize, Deserialize};
use tauri::{Manager, PhysicalPosition, PhysicalSize, Position, Size, WindowEvent};
use encoding_rs::{UTF_8, GBK};

mod workarea;
mod window_pos;
use window_pos::sane_window_pos;

// ============ 数据结构 ============

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase", default)]
struct AppConfig {
    theme: String,
    font_family: String,
    font_size: i32,
    csv_encoding: String,     // CSV 保存默认编码 auto | utf-8 | utf-8-bom | gbk
    csv_delimiter: String,    // CSV 保存默认分隔符 , | ; | tab | |
    csv_bom: bool,            // 导出 CSV 是否带 BOM（Excel 中文兼容）
    recent_limit: i32,
    recent_files: Vec<String>,
    // 窗口状态单独存 window_state.json，不参与 config.json（避免前端传 null 导致反序列化失败）
    #[serde(skip)]
    window_state: WindowState,
    #[serde(default)]
    follow_system: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct WindowState {
    width: i32, height: i32, x: i32, y: i32, maximized: bool,
}

// 表格文档：单元格一律按字符串存储（保真关键）
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct TableDoc {
    path: String,
    rows: Vec<Vec<String>>,
    delimiter: String,     // 实际分隔符 , | ; | tab | |
    encoding: String,      // 来源编码
    size: u64,
    readonly: bool,        // Excel 预览只读
    sheet: String,         // 当前 sheet 名（Excel）
    sheets: Vec<String>,   // 全部 sheet 名（Excel）
    source: String,        // csv | xlsx | xls | xlsm | ods
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct SheetInfo {
    name: String,
    rows: usize,
    cols: usize,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct BookInfo {
    path: String,
    sheets: Vec<SheetInfo>,
    source: String,
    delimiter: String,  // CSV 时给出检测到的分隔符
}

// ============ 打开体积护栏 ============
// 字节上限在读取前检查并限流读取，行/单元格上限在解析/分配前检查，避免大文件先撑爆内存再报错。
const MAX_CSV_OPEN_BYTES: u64 = 200 * 1024 * 1024;
const MAX_CSV_ROWS: usize = 1_000_000;
const MAX_CSV_CELLS: usize = 2_000_000;
const MAX_EXCEL_CELLS: usize = 2_000_000;

// ============ 编码 ============

fn detect_and_decode(bytes: &[u8]) -> (String, String) {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        let (s, _, _) = UTF_8.decode(&bytes[3..]);
        return ("utf-8-bom".into(), s.into_owned());
    }
    if bytes.starts_with(&[0xFF, 0xFE]) { return ("utf-16le".into(), decode_utf16le(&bytes[2..])); }
    if bytes.starts_with(&[0xFE, 0xFF]) { return ("utf-16be".into(), decode_utf16be(&bytes[2..])); }
    match std::str::from_utf8(bytes) {
        Ok(s) => ("utf-8".into(), s.to_string()),
        Err(_) => { let (s, _, _) = GBK.decode(bytes); ("gbk".into(), s.into_owned()) }
    }
}
fn decode_utf16le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_le_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&units)
}
fn decode_utf16be(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes.chunks_exact(2).map(|c| u16::from_be_bytes([c[0], c[1]])).collect();
    String::from_utf16_lossy(&units)
}
fn encode_text(s: &str, encoding: &str, bom: bool) -> Result<Vec<u8>, String> {
    Ok(match encoding {
        "utf-16le" => {
            let mut out = vec![0xFF, 0xFE];
            for u in s.encode_utf16() { out.extend_from_slice(&u.to_le_bytes()); }
            out
        }
        "utf-16be" => {
            let mut out = vec![0xFE, 0xFF];
            for u in s.encode_utf16() { out.extend_from_slice(&u.to_be_bytes()); }
            out
        }
        "gbk" => {
            let (b, _, had_errors) = GBK.encode(s);
            if had_errors { return Err("内容包含 GBK 无法表示的字符（如 emoji 或生僻字），请改用 UTF-8 编码保存".into()); }
            b.into_owned()
        }
        _ => {
            let mut out = Vec::new();
            if bom { out.extend_from_slice(&[0xEF, 0xBB, 0xBF]); }
            out.extend_from_slice(s.as_bytes());
            out
        }
    })
}

// 保存后回写 doc.encoding 时按「实际写出的字节」归一化：UTF-8 + BOM 记为 utf-8-bom，
// 避免下一次“自动（沿用原编码）”保存误以为原文件无 BOM 而把 BOM 去掉。
fn stored_encoding(encoding: &str, bom: bool) -> String {
    match (encoding, bom) {
        ("utf-8", true) => "utf-8-bom".to_string(),
        ("utf-8-bom", false) => "utf-8".to_string(),
        _ => encoding.to_string(),
    }
}

// 原子写入：先写临时文件再替换，避免中途崩溃把原文件截成空
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static SEQ: AtomicU64 = AtomicU64::new(0);
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() { fs::create_dir_all(parent).map_err(|e| format!("创建目录失败: {}", e))?; }
    }
    let base = path.file_name().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "file".into());
    // 临时名加进程内自增序号：仅含 pid 时，同进程并发保存同一目标（连按 Ctrl+S / 同一文件两个页签）
    // 会共用同名 tmp 互相 O_TRUNC 覆盖。加序号后每次保存用独立临时文件。
    let seq = SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!(".{}.{}.{}.tmp", base, std::process::id(), seq));
    // fsync：写入后立即 sync_all 强制落盘，避免断电时 rename 已完成但数据仍在页缓存 → 文件损坏。
    {
        use std::io::Write as _;
        let mut f = fs::File::create(&tmp).map_err(|e| format!("创建临时文件失败: {}", e))?;
        f.write_all(bytes).map_err(|e| format!("写入临时文件失败: {}", e))?;
        f.sync_all().map_err(|e| format!("刷新临时文件失败: {}", e))?;
    }
    // rename 成功即原子替换。Windows 上目标被 Excel/杀软短暂占用时 rename 会失败，
    // 做几次短重试（仍保持原子），避免去掉降级后常见场景直接保存失败。
    // 绝不回退到 fs::copy/fs::write：那会先 truncate 目标再写，中途崩溃 = 原文件变空/半截。
    let mut last_err = String::new();
    for attempt in 0..4 {
        match fs::rename(&tmp, path) {
            Ok(()) => return Ok(()),
            Err(e) => {
                last_err = e.to_string();
                if attempt < 3 { std::thread::sleep(std::time::Duration::from_millis(50 * (attempt + 1))); }
            }
        }
    }
    let _ = fs::remove_file(&tmp);
    Err(format!("保存失败（目标文件可能被占用），原文件未改动: {}", last_err))
}

// ============ 路径辅助 ============

fn data_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf()));
    if let Some(dir) = exe_dir {
        let data = dir.join("data");
        if fs::create_dir_all(&data).is_ok() {
            let probe = data.join(".write_test");
            if fs::write(&probe, b"").is_ok() {
                let _ = fs::remove_file(&probe);
                return Ok(data);
            }
        }
    }
    let dir = app.path().app_data_dir().map_err(|e| format!("获取数据目录失败: {}", e))?;
    fs::create_dir_all(&dir).ok();
    Ok(dir)
}
fn config_path(app: &tauri::AppHandle) -> Result<PathBuf, String> { Ok(data_dir(app)?.join("config.json")) }
fn snapshot_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let d = data_dir(app)?.join("snapshots");
    fs::create_dir_all(&d).ok();
    Ok(d)
}
fn default_config() -> AppConfig {
    AppConfig {
        theme: "follow".into(), font_family: "Microsoft YaHei".into(), font_size: 13,
        csv_encoding: "auto".into(), csv_delimiter: ",".into(), csv_bom: true,
        recent_limit: 10, recent_files: vec![], window_state: WindowState::default(),
        follow_system: true,
    }
}

// ============ CSV 解析 ============

fn delim_char(s: &str) -> u8 {
    match s { ";" => b';', "\t" | "tab" => b'\t', "|" => b'|', _ => b',' }
}
fn delim_name(c: u8) -> String {
    match c { b';' => ";".into(), b'\t' => "tab".into(), b'|' => "|".into(), _ => ",".into() }
}

// 自动检测分隔符：首 20 行，取"每行列数稳定且最多"的候选
fn detect_delimiter(text: &str) -> u8 {
    let candidates = [b',', b';', b'\t', b'|'];
    let lines: Vec<&str> = text.lines().take(20).collect();
    if lines.is_empty() { return b','; }
    let mut best = b',';
    let mut best_score = 0.0f64;
    for &c in &candidates {
        let mut counts = Vec::new();
        for line in &lines {
            let mut n = 0usize;
            let mut in_quote = false;
            let bytes = line.as_bytes();
            let mut i = 0;
            while i < bytes.len() {
                if bytes[i] == b'"' {
                    if in_quote && i + 1 < bytes.len() && bytes[i + 1] == b'"' { i += 2; continue; }
                    in_quote = !in_quote;
                } else if bytes[i] == c && !in_quote { n += 1; }
                i += 1;
            }
            counts.push(n);
        }
        let first = counts[0];
        if first == 0 { continue; }
        let stable = counts.iter().filter(|&&x| x == first).count() as f64 / counts.len() as f64;
        let avg = counts.iter().sum::<usize>() as f64 / counts.len() as f64;
        let score = avg * (0.5 + 0.5 * stable);
        if score > best_score { best_score = score; best = c; }
    }
    best
}

fn parse_csv_text_limited(
    text: &str,
    delimiter: u8,
    max_rows: usize,
    max_cells: usize,
) -> Result<Vec<Vec<String>>, String> {
    let mut rdr = csv::ReaderBuilder::new()
        .has_headers(false).delimiter(delimiter).flexible(true)
        .from_reader(text.as_bytes());
    let mut rows = Vec::new();
    let mut cells = 0usize;
    for result in rdr.records() {
        let record = result.map_err(|e| format!("CSV 解析失败: {}", e))?;
        if rows.len() >= max_rows {
            return Err(format!("表格行数超过安全上限（最多 {} 行），请拆分后再打开。", max_rows));
        }
        cells = cells.saturating_add(record.len());
        if cells > max_cells {
            return Err(format!("表格单元格数量超过安全上限（最多 {} 个），请拆分后再打开。", max_cells));
        }
        rows.push(record.iter().map(|s| s.to_string()).collect());
    }
    Ok(rows)
}

fn parse_csv_text(text: &str, delimiter: u8) -> Result<Vec<Vec<String>>, String> {
    parse_csv_text_limited(text, delimiter, MAX_CSV_ROWS, MAX_CSV_CELLS)
}

fn rows_to_csv(rows: &[Vec<String>], delimiter: u8) -> Result<String, String> {
    // flexible(true)：读取端 parse_csv_text 已开启 flexible，允许参差行；写出端必须同样开启，
    // 否则「空白表补洞产生的 [1,0,2] 参差行」或任何列数不齐的 CSV 在保存时 100% 失败。
    let mut wtr = csv::WriterBuilder::new()
        .has_headers(false).flexible(true).delimiter(delimiter).from_writer(Vec::new());
    for row in rows { wtr.write_record(row).map_err(|e| format!("CSV 写出失败: {}", e))?; }
    let bytes = wtr.into_inner().map_err(|e| format!("CSV 写出失败: {}", e))?;
    String::from_utf8(bytes).map_err(|e| format!("CSV 编码失败: {}", e))
}

fn is_csv_ext(ext: &str) -> bool { matches!(ext, "csv" | "tsv" | "tab" | "txt") }
fn is_excel_ext(ext: &str) -> bool { matches!(ext, "xlsx" | "xlsm" | "xls" | "xlsb" | "ods") }

// ============ Excel 读取（calamine） ============
// 单元格值统一转字符串。规则：
//  - 整数/浮点：整数去掉 .0；浮点保留精度
//  - 日期/时间：to_ymd_hms_milli 拼成 "YYYY-MM-DD HH:MM:SS"（纯日期去掉 00:00:00），
//    不依赖 chrono feature，也不会把日期显示成一串序列号
//  - 布尔：TRUE / FALSE；错误：#REF! 等；空：空串
fn data_to_string(d: &calamine::Data) -> String {
    use calamine::Data;
    match d {
        Data::Int(i) => i.to_string(),
        Data::Float(f) => {
            if f.fract() == 0.0 && f.is_finite() && f.abs() < 9e15 {
                format!("{}", *f as i64)
            } else {
                // 去掉浮点尾随 0，保留有效数字（如 3.14、0.5）
                let s = f.to_string();
                s
            }
        }
        Data::String(s) | Data::DateTimeIso(s) | Data::DurationIso(s) => s.clone(),
        Data::Bool(b) => if *b { "TRUE".into() } else { "FALSE".into() },
        Data::Error(e) => format!("#{:?}", e),
        Data::DateTime(dt) => {
            let (y, mo, day, h, mi, se, ms) = dt.to_ymd_hms_milli();
            if h == 0 && mi == 0 && se == 0 && ms == 0 {
                format!("{:04}-{:02}-{:02}", y, mo, day)
            } else if ms == 0 {
                format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}", y, mo, day, h, mi, se)
            } else {
                format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}.{:03}", y, mo, day, h, mi, se, ms)
            }
        }
        Data::Empty => String::new(),
    }
}

// 统一校验工作表按 A1 补齐后的矩形面积，防止稀疏远单元格被放大成巨大内存；u128 避免乘法溢出。
fn check_excel_area(rows: usize, cols: usize) -> Result<(), String> {
    let cells = rows as u128 * cols as u128;
    if cells > MAX_EXCEL_CELLS as u128 {
        return Err(format!(
            "工作表范围过大（按 A1 补齐后约 {} 行 × {} 列，共 {} 个单元格，超过安全上限 {}），为避免内存不足已拒绝打开。请拆分或缩小工作表后再试。",
            rows, cols, cells, MAX_EXCEL_CELLS
        ));
    }
    Ok(())
}

// 读某个工作表为行矩阵。range.start() 给出左上角真实坐标，用于把空白前导行列补齐到 A1。
fn read_sheet_rows(range: &calamine::Range<calamine::Data>) -> Result<Vec<Vec<String>>, String> {
    let (start_row, start_col) = range.start().unwrap_or((0, 0));
    let (end_row, end_col) = range.end().unwrap_or((0, 0));
    let sr = start_row as usize;
    let sc = start_col as usize;
    let er = end_row as usize + 1;
    let ec = end_col as usize + 1;
    check_excel_area(er, ec)?;
    let mut rows = vec![vec![String::new(); ec]; er];
    for (row_idx, row) in rows.iter_mut().enumerate().take(er).skip(sr) {
        for col_idx in sc..ec {
            if let Some(v) = range.get((row_idx - sr, col_idx - sc)) {
                row[col_idx] = data_to_string(v);
            }
        }
    }
    Ok(rows)
}

// 打开工作簿并取工作表信息（供 inspect_file 用）
fn inspect_excel(path: &Path) -> Result<BookInfo, String> {
    use calamine::Reader;
    let mut wb = calamine::open_workbook_auto(path)
        .map_err(|e| format!("打开 Excel 失败: {}", e))?;
    let names = wb.sheet_names();
    let mut sheets = Vec::new();
    for name in &names {
        let (rows, cols) = match wb.worksheet_range(name) {
            Ok(r) => (r.height(), r.width()),
            Err(_) => (0, 0),
        };
        sheets.push(SheetInfo { name: name.clone(), rows, cols });
    }
    let ext = path.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    Ok(BookInfo { path: path.to_string_lossy().to_string(), sheets, source: ext, delimiter: String::new() })
}

fn resolve_excel_sheet(names: &[String], sheet: &str) -> Result<String, String> {
    if sheet.is_empty() {
        names.first().cloned().ok_or_else(|| "工作簿中没有工作表".to_string())
    } else if names.iter().any(|n| n == sheet) {
        Ok(sheet.to_string())
    } else {
        Err(format!("找不到工作表「{}」", sheet))
    }
}

fn make_excel_doc(path: &Path, sheets: Vec<String>, sheet: String, rows: Vec<Vec<String>>) -> TableDoc {
    let size = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    let ext = path.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    TableDoc {
        path: path.to_string_lossy().to_string(), rows, delimiter: String::new(),
        encoding: String::new(), size, readonly: true, sheet,
        sheets, source: ext,
    }
}

// xlsx/xlsb 流式读取：边读边校验按 A1 补齐后的矩形面积与非空单元格数，
// 在分配整表内存之前就拒绝稀疏远单元格/超大工作表，避免 calamine 的稠密 Range 先把内存撑爆。
fn collect_excel_rows<'a, E, F>(
    mut next: F,
    sheet: &str,
) -> Result<Vec<Vec<String>>, String>
where
    E: std::fmt::Display,
    F: FnMut() -> Result<Option<calamine::Cell<calamine::DataRef<'a>>>, E>,
{
    let mut raw: Vec<((u32, u32), calamine::Data)> = Vec::new();
    let mut max_row = 0u32;
    let mut max_col = 0u32;
    loop {
        let cell = match next() {
            Ok(Some(cell)) => cell,
            Ok(None) => break,
            Err(e) => return Err(format!("读取工作表「{}」失败: {}", sheet, e)),
        };
        let (row, col) = cell.get_position();
        if matches!(cell.get_value(), calamine::DataRef::Empty) {
            continue;
        }
        if row > max_row { max_row = row; }
        if col > max_col { max_col = col; }
        check_excel_area(max_row as usize + 1, max_col as usize + 1)?;
        if raw.len() >= MAX_EXCEL_CELLS {
            return Err(format!(
                "工作表「{}」非空单元格数量超过安全上限 {}，为避免内存不足已拒绝打开。请拆分或缩小工作表后再试。",
                sheet, MAX_EXCEL_CELLS
            ));
        }
        raw.push(((row, col), cell.get_value().clone().into()));
    }
    let row_count = max_row as usize + 1;
    let col_count = max_col as usize + 1;
    check_excel_area(row_count, col_count)?;
    let mut rows = vec![vec![String::new(); col_count]; row_count];
    for ((row, col), data) in raw {
        rows[row as usize][col as usize] = data_to_string(&data);
    }
    Ok(rows)
}

// 读指定工作表为 TableDoc（Excel 一律只读，避免改完无法写回 xlsx）
fn read_excel_doc(path: &Path, sheet: &str) -> Result<TableDoc, String> {
    use calamine::Reader;
    let ext = path.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    // 旧版 .xls 走全表解析，提前把 calamine 内部单元格上限收到业务上限，避免打开阶段先分配上亿单元格。
    if ext == "xls" {
        let file = fs::File::open(path).map_err(|e| format!("打开 Excel 失败: {}", e))?;
        let mut options = calamine::XlsOptions::default();
        options.max_cells = MAX_EXCEL_CELLS;
        let mut wb = match calamine::Xls::new_with_options(std::io::BufReader::new(file), options) {
            Ok(wb) => wb,
            Err(calamine::XlsError::CellLimitExceeded { .. }) => {
                return Err(format!(
                    "Excel 工作簿单元格数量超过安全上限 {}，为避免内存不足已拒绝打开。请拆分或缩小工作簿后再试。",
                    MAX_EXCEL_CELLS
                ));
            }
            Err(e) => return Err(format!("打开 Excel 失败: {}", e)),
        };
        let names = wb.sheet_names();
        let target = resolve_excel_sheet(&names, sheet)?;
        let range = wb.worksheet_range(&target)
            .map_err(|e| format!("读取工作表「{}」失败: {}", target, e))?;
        let rows = read_sheet_rows(&range)?;
        return Ok(make_excel_doc(path, names, target, rows));
    }
    let mut wb = calamine::open_workbook_auto(path)
        .map_err(|e| format!("打开 Excel 失败: {}", e))?;
    let names = wb.sheet_names();
    let target = resolve_excel_sheet(&names, sheet)?;
    let rows = match &mut wb {
        calamine::Sheets::Xlsx(xlsx) => {
            let mut reader = xlsx.worksheet_cells_reader(&target)
                .map_err(|e| format!("读取工作表「{}」失败: {}", target, e))?;
            collect_excel_rows(|| reader.next_cell(), &target)?
        }
        calamine::Sheets::Xlsb(xlsb) => {
            let mut reader = xlsb.worksheet_cells_reader(&target)
                .map_err(|e| format!("读取工作表「{}」失败: {}", target, e))?;
            collect_excel_rows(|| reader.next_cell(), &target)?
        }
        other => {
            let range = other.worksheet_range(&target)
                .map_err(|e| format!("读取工作表「{}」失败: {}", target, e))?;
            read_sheet_rows(&range)?
        }
    };
    Ok(make_excel_doc(path, names, target, rows))
}

// 换行归一化：无 \r 时零拷贝直接返回；有 \r 时单次遍历原地构建，同时处理 CRLF 与 CR。
// 避免旧实现两次 replace() 对大文件各做一次全量拷贝（长单元格 CSV 上曾导致 1.9s + 1GB 内存尖峰）。
fn normalize_newlines(s: String) -> String {
    if !s.as_bytes().contains(&b'\r') { return s; }  // 绝大多数 LF 文件：零拷贝
    let bytes = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            out.push('\n');
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' { i += 2; } else { i += 1; }
        } else {
            // 逐字节 ASCII 段批量写入，非 ASCII 按字符边界处理
            let ch = s[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn csv_too_large_error(size: u64, max_bytes: u64) -> String {
    format!(
        "文件 {:.0} MB 超过安全上限 {:.0} MB，全量加载可能耗尽内存。请拆分后再打开。",
        size as f64 / 1048576.0,
        max_bytes as f64 / 1048576.0
    )
}

// 先检查文件大小再限流读取：绝不把超过上限的文件整块读进内存后才报错。
fn read_csv_bytes_limited(path: &Path, max_bytes: u64) -> Result<Vec<u8>, String> {
    use std::io::Read as _;
    let file = fs::File::open(path).map_err(|e| format!("读取失败: {}", e))?;
    let meta = file.metadata().map_err(|e| format!("读取失败: {}", e))?;
    if meta.len() > max_bytes {
        return Err(csv_too_large_error(meta.len(), max_bytes));
    }
    let mut bytes = Vec::with_capacity(meta.len().min(max_bytes) as usize);
    let mut limited = file.take(max_bytes.saturating_add(1));
    limited.read_to_end(&mut bytes).map_err(|e| format!("读取失败: {}", e))?;
    // 复核实际读到的字节数，防止检查后文件继续增长，或特殊文件大小与实际读数不一致。
    if bytes.len() as u64 > max_bytes {
        return Err(csv_too_large_error(bytes.len() as u64, max_bytes));
    }
    Ok(bytes)
}

fn read_csv_doc(path: &Path, forced_delim: Option<&str>) -> Result<TableDoc, String> {
    // 大文件护栏：全量读 + 解码 + Vec<Vec<String>> 的内存放大约 10 倍，
    // 超限文件在 4GB 机器上会无提示 OOM。先查大小并限流读取，超过 200MB 明确拒绝而非静默猝死。
    let bytes = read_csv_bytes_limited(path, MAX_CSV_OPEN_BYTES)?;
    let size = bytes.len() as u64;
    let (encoding, raw) = detect_and_decode(&bytes);
    drop(bytes);  // 解码后原始字节不再需要，及时释放，降低峰值内存
    // GBK 兜底解码永不失败：随机二进制会被硬解成乱码且保存后不可逆。
    // 检测 U+FFFD 替换字符比例，超过 1% 视为非文本/编码不支持，明确拒绝。
    let gbk_suspect = encoding == "gbk";
    let bad = raw.chars().filter(|&c| c == '\u{FFFD}').count();
    if gbk_suspect && !raw.is_empty() && bad as f64 / raw.chars().count() as f64 > 0.01 {
        return Err("无法识别文件编码（疑似二进制或非文本），为避免数据损坏已拒绝打开。请确认是 UTF-8/UTF-16/GBK 文本。".into());
    }
    let text = normalize_newlines(raw);
    let delim = match forced_delim {
        Some(s) if !s.is_empty() => delim_char(s),
        _ => detect_delimiter(&text),
    };
    let mut rows = parse_csv_text(&text, delim)?;
    // 空文件（0 字节/仅换行）解析后没有任何行，前端会渲染成“无单元格可编辑”的死页签；
    // 补一个空单元格，保证至少 1 行 × 1 列可输入。
    if rows.is_empty() { rows.push(vec![String::new()]); }
    Ok(TableDoc {
        path: path.to_string_lossy().to_string(), rows, delimiter: delim_name(delim),
        encoding, size, readonly: false, sheet: String::new(), sheets: vec![], source: "csv".into(),
    })
}

// ============ 文件命令 ============

#[tauri::command]
fn open_table_file(forced_delim: Option<String>) -> Result<TableDoc, String> {
    let path = rfd::FileDialog::new()
        .add_filter("表格文件 (CSV / Excel)", &["csv", "tsv", "tab", "txt", "xlsx", "xlsm", "xls", "xlsb", "ods"])
        .add_filter("CSV 表格", &["csv", "tsv", "tab", "txt"])
        .add_filter("Excel 工作簿", &["xlsx", "xlsm", "xls", "xlsb", "ods"])
        .pick_file().ok_or("未选择文件")?;
    let ext = path.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if is_excel_ext(&ext) {
        return read_excel_doc(&path, "");
    }
    if !is_csv_ext(&ext) {
        return Err(format!("不支持的文件格式 .{}，请打开 CSV 或 Excel 文件", ext));
    }
    read_csv_doc(&path, forced_delim.as_deref())
}

#[tauri::command]
fn inspect_file(path: String) -> Result<BookInfo, String> {
    let p = PathBuf::from(&path);
    let ext = p.extension().map(|s| s.to_string_lossy().to_ascii_lowercase()).unwrap_or_default();
    if is_excel_ext(&ext) {
        return inspect_excel(&p);
    }
    if !is_csv_ext(&ext) {
        return Err(format!("不支持的文件格式 .{}", ext));
    }
    // 分隔符探测只需开头少量样本：原实现整文件 fs::read + 解码 + 旧式两遍 replace，
    // 200MB 文件仅此一步就 600ms / 800MB 峰值。改为只读前 64KB，并用 O(n) 的归一化。
    use std::io::Read as _;
    let mut f = fs::File::open(&p).map_err(|e| format!("读取失败: {}", e))?;
    let mut head = vec![0u8; 64 * 1024];
    let n = f.read(&mut head).unwrap_or(0);
    head.truncate(n);
    let (_, raw) = detect_and_decode(&head);
    let text = normalize_newlines(raw);
    let d = detect_delimiter(&text);
    Ok(BookInfo { path, sheets: vec![], source: "csv".into(), delimiter: delim_name(d) })
}

#[tauri::command]
fn read_csv_path(path: String, delim: Option<String>) -> Result<TableDoc, String> {
    read_csv_doc(&PathBuf::from(&path), delim.as_deref())
}

#[tauri::command]
fn read_excel_sheet(path: String, sheet: String) -> Result<TableDoc, String> {
    read_excel_doc(&PathBuf::from(&path), &sheet)
}

#[tauri::command]
fn get_launch_file() -> Result<Option<String>, String> {
    for arg in std::env::args().skip(1) {
        if arg.starts_with('-') { continue; }
        let p = PathBuf::from(&arg);
        if p.is_file() { return Ok(Some(arg)); }
    }
    Ok(None)
}

#[tauri::command]
fn save_csv(path: String, doc: TableDoc, encoding: String, bom: bool, delim: Option<String>) -> Result<TableDoc, String> {
    let d = delim.map(|x| delim_char(&x)).unwrap_or_else(|| delim_char(&doc.delimiter));
    let text = rows_to_csv(&doc.rows, d)?;
    let bytes = encode_text(&text, &encoding, bom)?;
    atomic_write(Path::new(&path), &bytes)?;
    let mut out = doc;
    out.path = path.clone();
    out.encoding = stored_encoding(&encoding, bom);
    out.delimiter = delim_name(d);
    out.size = bytes.len() as u64;
    out.readonly = false;
    Ok(out)
}

#[tauri::command]
fn save_csv_as(doc: TableDoc, encoding: String, bom: bool, delim: Option<String>, default_name: Option<String>) -> Result<TableDoc, String> {
    let d = delim.map(|x| delim_char(&x)).unwrap_or_else(|| delim_char(&doc.delimiter));
    let suggested = default_name
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "未命名.csv".to_string());
    let path = rfd::FileDialog::new()
        .set_file_name(&suggested)
        .add_filter("CSV", &["csv"])
        .add_filter("所有文件", &["*"])
        .save_file().ok_or("未选择保存位置")?;
    let text = rows_to_csv(&doc.rows, d)?;
    let bytes = encode_text(&text, &encoding, bom)?;
    atomic_write(&path, &bytes)?;
    let mut out = doc;
    out.path = path.to_string_lossy().to_string();
    out.encoding = stored_encoding(&encoding, bom);
    out.delimiter = delim_name(d);
    out.size = bytes.len() as u64;
    out.readonly = false;
    Ok(out)
}

// CSV → Excel：从零新建 xlsx（rust_xlsxwriter 流式），不编辑旧文件
// 导出前校验 Excel 上限（行 1048576 / 列 16384）：超限提前明确拒绝，避免写完后才报错或静默丢列。
fn check_xlsx_limits(row_count: usize, max_cols: usize) -> Result<(), String> {
    const MAX_XLSX_ROWS: usize = 1_048_576;
    const MAX_XLSX_COLS: usize = 16_384;
    if row_count > MAX_XLSX_ROWS {
        return Err(format!("表格有 {} 行，超过 Excel 上限 {} 行，无法导出", row_count, MAX_XLSX_ROWS));
    }
    if max_cols > MAX_XLSX_COLS {
        return Err(format!("表格有 {} 列，超过 Excel 上限 {} 列，无法导出（本表不会被截断）", max_cols, MAX_XLSX_COLS));
    }
    Ok(())
}

// 数字识别谓词：与前端单元格高亮规则保持一致，且必须保真。
// 只把「标准十进制、无前导零、无正号/科学计数法、有限值」当数字，其余按字符串写入。
fn is_xlsx_numeric(trimmed: &str) -> bool {
    !trimmed.is_empty()
        && trimmed.len() < 15
        && {
            let body = trimmed.strip_prefix('-').unwrap_or(trimmed);
            // 排除前导零：允许 "0" 与 "0.xxx"，但禁止 "007"/"00.5"
            let no_leading_zero = !body.starts_with('0')
                || body == "0"
                || body.starts_with("0.");
            !body.is_empty()
                && no_leading_zero
                && body.chars().all(|ch| ch.is_ascii_digit() || ch == '.')
                && body.matches('.').count() <= 1
                && trimmed.parse::<f64>().map(|v| v.is_finite()).unwrap_or(false)
        }
}

#[tauri::command]
fn export_xlsx(doc: TableDoc) -> Result<String, String> {
    use rust_xlsxwriter::Workbook;
    let max_cols = doc.rows.iter().map(|r| r.len()).max().unwrap_or(0);
    check_xlsx_limits(doc.rows.len(), max_cols)?;
    let path = rfd::FileDialog::new()
        .set_file_name("导出.xlsx")
        .add_filter("Excel 工作簿", &["xlsx"])
        .save_file().ok_or("未选择导出位置")?;
    let mut wb = Workbook::new();
    let sheet = wb.add_worksheet();
    sheet.set_name("Sheet1").map_err(|e| format!("设置表名失败: {}", e))?;
    // 表头加粗样式（set_bold 消费 self 并返回新 Format）
    let header_fmt = rust_xlsxwriter::Format::new().set_bold();
    for (r, row) in doc.rows.iter().enumerate() {
        for (c, cell) in row.iter().enumerate() {
            let col = c as u16;
            // 数字识别谓词与前端高亮规则一致；保真细节见 is_xlsx_numeric 注释
            let trimmed = cell.trim();
            let is_numeric = is_xlsx_numeric(trimmed);
            if is_numeric {
                let num: f64 = trimmed.parse().unwrap_or(0.0);
                if r == 0 {
                    sheet.write_number_with_format(r as u32, col, num, &header_fmt).map_err(|e| format!("写入失败: {}", e))?;
                } else {
                    sheet.write_number(r as u32, col, num).map_err(|e| format!("写入失败: {}", e))?;
                }
            } else if r == 0 {
                sheet.write_string_with_format(r as u32, col, cell, &header_fmt).map_err(|e| format!("写入失败: {}", e))?;
            } else {
                sheet.write_string(r as u32, col, cell).map_err(|e| format!("写入失败: {}", e))?;
            }
        }
    }
    wb.save(&path).map_err(|e| format!("导出 Excel 失败: {}", e))?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
fn set_title(app: tauri::AppHandle, title: String) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        win.set_title(&title).map_err(|e| format!("设置标题失败: {}", e))?;
    }
    Ok(())
}

// ============ 配置命令 ============

#[tauri::command]
fn read_config(app: tauri::AppHandle) -> Result<AppConfig, String> {
    let p = config_path(&app)?;
    if !p.exists() { return Ok(default_config()); }
    let s = fs::read_to_string(&p).map_err(|e| format!("读取配置失败: {}", e))?;
    Ok(serde_json::from_str(&s).unwrap_or_else(|_| default_config()))
}

#[tauri::command]
fn write_config(app: tauri::AppHandle, config: AppConfig) -> Result<(), String> {
    let p = config_path(&app)?;
    let s = serde_json::to_string_pretty(&config).map_err(|e| format!("序列化配置失败: {}", e))?;
    atomic_write(&p, s.as_bytes())
}

// ============ 快照（崩溃恢复）—— 复用简记机制，content 存表格 JSON 字符串 ============

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SnapshotDoc {
    path: String,
    source: String,
    sheet: String,
    content: String,   // JSON 序列化的 TableDoc（不透明字符串，后端不解析）
    readonly: bool,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Snapshot {
    #[serde(default)]
    docs: Vec<SnapshotDoc>,
    ts: u64,
}

const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;

fn snapshot_size_ok(total_bytes: usize) -> bool {
    total_bytes <= MAX_SNAPSHOT_BYTES
}

#[tauri::command]
fn write_snapshot(app: tauri::AppHandle, docs: Vec<SnapshotDoc>) -> Result<(), String> {
    let total: usize = docs.iter().map(|d| d.content.len()).sum();
    if !snapshot_size_ok(total) {
        return Err(format!("快照内容过大（约 {} MB），已跳过自动备份，请手动保存", total / 1_048_576));
    }
    let dir = snapshot_dir(&app)?;
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos();
    let snap = Snapshot { docs, ts: nanos as u64 };
    let json = serde_json::to_string(&snap).map_err(|e| format!("序列化快照失败: {}", e))?;
    atomic_write(&dir.join(format!("snap_{}.snap", nanos)), json.as_bytes())?;
    let mut snaps: Vec<_> = fs::read_dir(&dir).ok().into_iter().flatten()
        .filter_map(|e| e.ok()).filter(|e| e.path().extension().map(|x| x == "snap").unwrap_or(false)).collect();
    snaps.sort_by_key(|e| e.file_name());
    while snaps.len() > 3 { let old = snaps.remove(0); fs::remove_file(old.path()).ok(); }
    Ok(())
}

#[tauri::command]
fn read_latest_snapshot(app: tauri::AppHandle) -> Result<Option<Snapshot>, String> {
    let dir = snapshot_dir(&app)?;
    let mut snaps: Vec<_> = fs::read_dir(&dir).ok().into_iter().flatten()
        .filter_map(|e| e.ok()).filter(|e| e.path().extension().map(|x| x == "snap").unwrap_or(false)).collect();
    snaps.sort_by_key(|e| e.file_name());
    while let Some(latest) = snaps.pop() {
        if let Ok(s) = fs::read_to_string(latest.path()) {
            if let Ok(snap) = serde_json::from_str::<Snapshot>(&s) { return Ok(Some(snap)); }
        }
    }
    Ok(None)
}

#[tauri::command]
fn clear_snapshots(app: tauri::AppHandle) -> Result<(), String> {
    let dir = snapshot_dir(&app)?;
    if let Ok(entries) = fs::read_dir(&dir) {
        for e in entries.flatten() {
            if e.path().extension().map(|x| x == "snap").unwrap_or(false) { fs::remove_file(e.path()).ok(); }
        }
    }
    Ok(())
}

// ============ 数据清理（白名单，绝不误删用户文件） ============

#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct DataUsage { files: usize, bytes: u64, snapshots: usize, temps: usize }

fn cleanup_targets(dir: &Path) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir.join("snapshots")) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() { continue; }
            let name = e.file_name().to_string_lossy().into_owned();
            let is_snap = p.extension().map(|x| x == "snap").unwrap_or(false);
            // 快照原子写入若中途失败，可能在 snapshots\ 留下 .*.tmp 残留，一并纳入清理
            let is_tmp = name.starts_with('.') && name.ends_with(".tmp");
            if is_snap || is_tmp { out.push(p); }
        }
    }
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            let p = e.path();
            if !p.is_file() { continue; }
            let name = e.file_name().to_string_lossy().into_owned();
            if name == ".write_test" || (name.starts_with('.') && name.ends_with(".tmp")) { out.push(p); }
        }
    }
    out
}

#[tauri::command]
fn data_usage(app: tauri::AppHandle) -> Result<DataUsage, String> {
    let dir = data_dir(&app)?;
    let mut u = DataUsage::default();
    for p in cleanup_targets(&dir) {
        u.files += 1;
        u.bytes += fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if p.extension().map(|x| x == "snap").unwrap_or(false) { u.snapshots += 1; } else { u.temps += 1; }
    }
    Ok(u)
}

#[tauri::command]
fn cleanup_data(app: tauri::AppHandle) -> Result<DataUsage, String> {
    let dir = data_dir(&app)?;
    let mut u = DataUsage::default();
    for p in cleanup_targets(&dir) {
        let n = fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
        if fs::remove_file(&p).is_ok() {
            u.files += 1;
            u.bytes += n;
            if p.extension().map(|x| x == "snap").unwrap_or(false) { u.snapshots += 1; } else { u.temps += 1; }
        }
    }
    Ok(u)
}

// ============ 窗口 ============

/// 窗口最小逻辑尺寸，与 tauri.conf 的 minWidth/minHeight 保持一致。
const MIN_W: i32 = 640;
const MIN_H: i32 = 400;

fn window_state_path(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    Ok(data_dir(app)?.join("window_state.json"))
}

/// 前端首屏是否已渲染完成（app.js 在首帧绘制后调用 frontend_ready）。
static FRONTEND_READY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// 主窗口是否已经显示过（show 只做一次，前端回调与看门狗谁先到谁负责显示）。
static MAIN_REVEALED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// 显示主窗口并聚焦。窗口在 tauri.conf.json 里 visible=false 创建，
/// 等前端真正画出首帧后才调这里，避免先弹出白底窗口再等页面加载（启动闪白）。
fn reveal_main_window(app: &tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    if MAIN_REVEALED.swap(true, Ordering::SeqCst) { return; }
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 前端首帧就绪回调：立刻显示窗口。
#[tauri::command]
fn frontend_ready(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    FRONTEND_READY.store(true, Ordering::SeqCst);
    reveal_main_window(&app);
}

/// 看门狗：前端因脚本错误等原因迟迟不回调时，最多等 1.5 秒兜底显示，
/// 保证窗口不会永远藏着。
fn spawn_show_watchdog(app: tauri::AppHandle) {
    use std::sync::atomic::Ordering;
    std::thread::spawn(move || {
        for _ in 0..75 {
            if MAIN_REVEALED.load(Ordering::SeqCst) { return; }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        if !FRONTEND_READY.load(Ordering::SeqCst) { reveal_main_window(&app); }
    });
}

/// 恢复上次保存的窗口尺寸/位置/最大化状态；返回是否成功读到并应用了有效状态。
/// 不在这里 show：等前端首帧就绪（frontend_ready）或看门狗兜底再显示。
fn restore_window(app: &tauri::AppHandle) -> bool {
    let Ok(p) = window_state_path(app) else { return false };
    let Ok(s) = fs::read_to_string(&p) else { return false };
    let Ok(ws) = serde_json::from_str::<WindowState>(&s) else { return false };
    let Some(win) = app.get_webview_window("main") else { return false };
    // 尺寸一律按物理像素存取。旧构建曾把逻辑尺寸写进这里，恢复时又当物理像素用，
    // 结果是每启动一次窗口就缩一圈（1280 -> 640 -> 320…）。这里对脏数据做最小尺寸钳制，
    // 保证任何历史值都不会把窗口恢复成不可用的小窗。
    let scale = win.scale_factor().unwrap_or(1.0);
    let min_w = (MIN_W as f64 * scale) as i32;
    let min_h = (MIN_H as f64 * scale) as i32;
    if ws.width > 0 && ws.height > 0 {
        let w = ws.width.max(min_w) as u32;
        let h = ws.height.max(min_h) as u32;
        let _ = win.set_size(Size::Physical(PhysicalSize::new(w, h)));
    }
    if sane_window_pos(ws.x, ws.y) && (ws.x != 0 || ws.y != 0) {
        let _ = win.set_position(Position::Physical(PhysicalPosition::new(ws.x, ws.y)));
    }
    if ws.maximized { let _ = win.maximize(); }
    true
}

fn save_window(app: &tauri::AppHandle) {
    let win = match app.get_webview_window("main") { Some(w) => w, None => return };
    let p = match window_state_path(app) { Ok(p) => p, Err(_) => return };
    let scale = win.scale_factor().unwrap_or(1.0);
    let size = win.inner_size().unwrap_or(PhysicalSize::new(1280, 800));
    // 与 tauri.conf 的 minWidth/minHeight（逻辑 640/400）对齐；比这还小的值只可能来自
    // 隐藏窗口未完成布局的阶段，写进去会让下次启动窗口异常，直接丢弃保留上一次的有效值。
    if size.width < (MIN_W as f64 * scale) as u32 || size.height < (MIN_H as f64 * scale) as u32 {
        return;
    }
    let pos = win.outer_position().unwrap_or(PhysicalPosition::new(0, 0));
    let ws = WindowState {
        width: size.width as i32,
        height: size.height as i32,
        x: pos.x, y: pos.y,
        maximized: win.is_maximized().unwrap_or(false),
    };
    if let Ok(s) = serde_json::to_string(&ws) { atomic_write(&p, s.as_bytes()).ok(); }
}

fn save_window_throttled(app: &tauri::AppHandle) {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs();
    let last = LAST.load(Ordering::Relaxed);
    if now.saturating_sub(last) >= 2 && LAST.compare_exchange(last, now, Ordering::Relaxed, Ordering::Relaxed).is_ok() {
        save_window(app);
    }
}

#[tauri::command]
fn force_close(app: tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") { let _ = win.destroy(); }
}

// ============ 字体 ============

fn is_chinese_font(name: &str) -> bool {
    if name.chars().any(|c| {
        ('\u{4E00}'..='\u{9FFF}').contains(&c)
            || ('\u{3400}'..='\u{4DBF}').contains(&c)
            || ('\u{F900}'..='\u{FAFF}').contains(&c)
    }) { return true; }
    let low = name.to_ascii_lowercase();
    const CN_ALIASES: &[&str] = &[
        "microsoft yahei", "yahei", "simsun", "simhei", "simkai", "simfang",
        "dengxian", "kaiti", "fangsong", "source han", "noto sans cjk",
        "noto serif cjk", "noto sans sc", "noto serif sc", "wenquanyi",
        "microsoft jhenghei", "mingliu", "pmingliu",
    ];
    CN_ALIASES.iter().any(|a| low.contains(a))
}

#[tauri::command]
fn list_system_fonts() -> Result<Vec<String>, String> {
    #[cfg(windows)]
    {
        use winreg::enums::{HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE};
        use winreg::RegKey;
        const FONT_KEY: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";
        let mut set = std::collections::BTreeSet::new();
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Ok(key) = RegKey::predef(root).open_subkey(FONT_KEY) {
                for item in key.enum_values() {
                    if let Ok((name, _)) = item {
                        let clean = match name.rfind('(') {
                            Some(i) if name.trim_end().ends_with(')') => name[..i].trim().to_string(),
                            _ => name.trim().to_string(),
                        };
                        if !clean.is_empty() && is_chinese_font(&clean) { set.insert(clean); }
                    }
                }
            }
        }
        if set.is_empty() {
            for f in ["Microsoft YaHei", "SimSun", "宋体", "微软雅黑", "黑体", "楷体"] {
                set.insert(f.to_string());
            }
        }
        Ok(set.into_iter().collect())
    }
    #[cfg(not(windows))]
    { Ok(vec![]) }
}

// ============ main ============

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            let restored = restore_window(app.handle());
            spawn_show_watchdog(app.handle().clone());
            if let Some(win) = app.get_webview_window("main") {
                // 首次启动（或无有效记忆状态）在工作区内居中；旧状态超出工作区时自动收口
                workarea::fit_window_to_work_area(&win, !restored);
                let handle = app.handle().clone();
                win.on_window_event(move |event| match event {
                    WindowEvent::Moved(_) | WindowEvent::Resized(_) => save_window_throttled(&handle),
                    WindowEvent::Destroyed => save_window(&handle),
                    _ => {}
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            open_table_file, inspect_file, read_csv_path, read_excel_sheet, get_launch_file,
            save_csv, save_csv_as, export_xlsx, set_title,
            read_config, write_config, write_snapshot, read_latest_snapshot, clear_snapshots,
            data_usage, cleanup_data, force_close, list_system_fonts, frontend_ready
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn fresh_temp_dir(tag: &str) -> PathBuf {
        let nanos = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos();
        let dir = std::env::temp_dir().join(format!("jianbiao_test_{}_{}_{}", tag, std::process::id(), nanos));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn decode_utf8_bom_and_plain_utf8() {
        let (enc, text) = detect_and_decode(&[0xEF, 0xBB, 0xBF, b'a', b',', b'b']);
        assert_eq!(enc, "utf-8-bom");
        assert_eq!(text, "a,b");
        let (enc, text) = detect_and_decode("姓名,年龄".as_bytes());
        assert_eq!(enc, "utf-8");
        assert_eq!(text, "姓名,年龄");
    }

    #[test]
    fn decode_utf16le_and_be() {
        let (enc, text) = detect_and_decode(&[0xFF, 0xFE, 0x2D, 0x4E, 0x87, 0x65]);
        assert_eq!(enc, "utf-16le");
        assert_eq!(text, "中文");
        let (enc, text) = detect_and_decode(&[0xFE, 0xFF, 0x4E, 0x2D, 0x65, 0x87]);
        assert_eq!(enc, "utf-16be");
        assert_eq!(text, "中文");
    }

    #[test]
    fn decode_gbk_fallback() {
        let (enc, text) = detect_and_decode(&[0xD6, 0xD0, 0xCE, 0xC4]);
        assert_eq!(enc, "gbk");
        assert_eq!(text, "中文");
    }

    #[test]
    fn encode_utf8_with_and_without_bom() {
        let with_bom = encode_text("中文", "utf-8", true).unwrap();
        assert_eq!(&with_bom[..3], &[0xEF, 0xBB, 0xBF]);
        let plain = encode_text("中文", "utf-8", false).unwrap();
        assert_eq!(plain, "中文".as_bytes());
    }

    #[test]
    fn encode_gbk_roundtrip_and_rejects_emoji() {
        let bytes = encode_text("中文", "gbk", false).unwrap();
        assert_eq!(bytes, vec![0xD6, 0xD0, 0xCE, 0xC4]);
        let err = encode_text("😀", "gbk", false).unwrap_err();
        assert!(err.contains("GBK"));
    }

    #[test]
    fn encode_utf16_roundtrip() {
        for enc in ["utf-16le", "utf-16be"] {
            let bytes = encode_text("中文A", enc, false).unwrap();
            let (detected, text) = detect_and_decode(&bytes);
            assert_eq!(detected, enc);
            assert_eq!(text, "中文A");
        }
    }

    #[test]
    fn delimiter_chars_and_names_roundtrip() {
        for (name, byte) in [(",", b','), (";", b';'), ("tab", b'\t'), ("\t", b'\t'), ("|", b'|'), ("?", b',')] {
            assert_eq!(delim_char(name), byte);
        }
        assert_eq!(delim_name(b','), ",");
        assert_eq!(delim_name(b';'), ";");
        assert_eq!(delim_name(b'\t'), "tab");
        assert_eq!(delim_name(b'|'), "|");
    }

    #[test]
    fn detect_delimiter_common_cases() {
        assert_eq!(detect_delimiter("a,b,c\n1,2,3\n"), b',');
        assert_eq!(detect_delimiter("a;b;c\n1;2;3\n"), b';');
        assert_eq!(detect_delimiter("a\tb\tc\n1\t2\t3\n"), b'\t');
        assert_eq!(detect_delimiter("a|b|c\n1|2|3\n"), b'|');
        // 引号里的逗号不参与计数
        assert_eq!(detect_delimiter("a,\"x,y\",b\n1,\"p,q\",2\n"), b',');
        // 空内容默认逗号
        assert_eq!(detect_delimiter(""), b',');
    }

    #[test]
    fn parse_csv_handles_quotes_and_multiline_cells() {
        let text = "name,note\n张三,\"你好\n世界\"\n李四,\"他说\"\"好\"\"\"\n";
        let rows = parse_csv_text(text, b',').unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[1][1], "你好\n世界");
        assert_eq!(rows[2][1], "他说\"好\"");
    }

    #[test]
    fn rows_to_csv_roundtrips_flexible_and_special_chars() {
        let rows = vec![
            vec!["a".to_string(), "带,逗号".to_string(), "换\n行".to_string()],
            vec!["只有一列".to_string()],
            vec!["x".to_string(), "\"引号\"".to_string(), "尾巴".to_string(), "多一列".to_string()],
        ];
        let text = rows_to_csv(&rows, b',').unwrap();
        let back = parse_csv_text(&text, b',').unwrap();
        assert_eq!(back, rows);
    }

    #[test]
    fn normalize_newlines_handles_crlf_and_cr() {
        assert_eq!(normalize_newlines("a\r\nb\rc\n".to_string()), "a\nb\nc\n");
        let lf = "a\nb\n".to_string();
        assert_eq!(normalize_newlines(lf.clone()), lf);
    }

    #[test]
    fn data_to_string_keeps_display_friendly_values() {
        use calamine::Data;
        assert_eq!(data_to_string(&Data::Int(42)), "42");
        assert_eq!(data_to_string(&Data::Float(3.0)), "3");
        assert_eq!(data_to_string(&Data::Float(3.14)), "3.14");
        assert_eq!(data_to_string(&Data::Float(0.5)), "0.5");
        assert_eq!(data_to_string(&Data::String("007".to_string())), "007");
        assert_eq!(data_to_string(&Data::Bool(true)), "TRUE");
        assert_eq!(data_to_string(&Data::Bool(false)), "FALSE");
        assert_eq!(data_to_string(&Data::Empty), "");
    }

    #[test]
    fn xlsx_numeric_predicate_is_conservative() {
        for s in ["0", "123", "-45", "3.14", "0.5", "-0.25"] {
            assert!(is_xlsx_numeric(s), "应识别为数字：{}", s);
        }
        for s in ["", "007", "00.5", "+42", "1e5", "1.2.3", "文字", "1234567890123456", " 1"] {
            assert!(!is_xlsx_numeric(s), "不应识别为数字：{}", s);
        }
    }

    #[test]
    fn xlsx_limits_accept_exact_bounds_and_reject_overflow() {
        assert!(check_xlsx_limits(0, 0).is_ok());
        assert!(check_xlsx_limits(1_048_576, 16_384).is_ok());
        let row_err = check_xlsx_limits(1_048_577, 1).unwrap_err();
        assert!(row_err.contains("行"), "{}", row_err);
        let col_err = check_xlsx_limits(1, 16_385).unwrap_err();
        assert!(col_err.contains("列"), "{}", col_err);
    }

    #[test]
    fn extension_classification() {
        for ext in ["csv", "tsv", "tab", "txt"] {
            assert!(is_csv_ext(ext));
            assert!(!is_excel_ext(ext));
        }
        for ext in ["xlsx", "xlsm", "xls", "xlsb", "ods"] {
            assert!(is_excel_ext(ext));
            assert!(!is_csv_ext(ext));
        }
        assert!(!is_csv_ext("exe"));
        assert!(!is_excel_ext("docx"));
    }

    #[test]
    fn default_config_values() {
        let cfg = default_config();
        assert_eq!(cfg.theme, "follow");
        assert!(cfg.follow_system);
        assert_eq!(cfg.font_family, "Microsoft YaHei");
        assert_eq!(cfg.font_size, 13);
        assert_eq!(cfg.csv_encoding, "auto");
        assert_eq!(cfg.csv_delimiter, ",");
        assert!(cfg.csv_bom);
        assert_eq!(cfg.recent_limit, 10);
    }

    #[test]
    fn app_config_uses_camel_case_and_skips_window_state() {
        let json = serde_json::to_string(&default_config()).unwrap();
        assert!(json.contains("\"fontFamily\""), "{}", json);
        assert!(json.contains("\"followSystem\":true"), "{}", json);
        assert!(!json.contains("font_family"), "{}", json);
        assert!(!json.contains("windowState"), "{}", json);
        let cfg: AppConfig = serde_json::from_str(r#"{"theme":"white","fontSize":16,"recentFiles":["a.csv"]}"#).unwrap();
        assert_eq!(cfg.theme, "white");
        assert_eq!(cfg.font_size, 16);
        assert_eq!(cfg.recent_files, vec!["a.csv".to_string()]);
    }

    #[test]
    fn table_doc_json_roundtrip_preserves_strings() {
        let doc = TableDoc {
            path: "C:\\数据\\测试.csv".into(),
            rows: vec![vec!["007".into(), "张三".into(), "3.14".into(), "".into()]],
            delimiter: ",".into(), encoding: "utf-8".into(), size: 12,
            readonly: false, sheet: String::new(), sheets: vec![], source: "csv".into(),
        };
        let json = serde_json::to_string(&doc).unwrap();
        assert!(json.contains("\"readonly\":false"));
        let back: TableDoc = serde_json::from_str(&json).unwrap();
        assert_eq!(back.rows, doc.rows);
        assert_eq!(back.path, doc.path);
        assert_eq!(back.source, "csv");
    }

    #[test]
    fn snapshot_size_limit_rejects_oversized_payload() {
        assert!(snapshot_size_ok(0));
        assert!(snapshot_size_ok(MAX_SNAPSHOT_BYTES));
        assert!(!snapshot_size_ok(MAX_SNAPSHOT_BYTES + 1));
    }

    #[test]
    fn snapshot_json_roundtrip() {
        let snap = Snapshot {
            docs: vec![SnapshotDoc {
                path: "C:\\数据\\测试.csv".into(),
                source: "csv".into(),
                sheet: String::new(),
                content: r#"{"rows":[["a","b"]]}"#.into(),
                readonly: false,
            }],
            ts: 123456,
        };
        let json = serde_json::to_string(&snap).unwrap();
        let back: Snapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(back.ts, 123456);
        assert_eq!(back.docs.len(), 1);
        assert_eq!(back.docs[0].path, snap.docs[0].path);
        assert_eq!(back.docs[0].content, snap.docs[0].content);
    }

    #[test]
    fn atomic_write_creates_parent_and_replaces_without_tmp_leftovers() {
        let dir = fresh_temp_dir("atomic");
        let target = dir.join("nested").join("表.csv");
        atomic_write(&target, "第一版".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "第一版");
        atomic_write(&target, "第二版,带逗号".as_bytes()).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "第二版,带逗号");
        let leftovers: Vec<_> = fs::read_dir(target.parent().unwrap()).unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(leftovers.is_empty(), "不应残留临时文件");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_csv_records_effective_encoding_for_bom() {
        let dir = fresh_temp_dir("saveenc");
        let path = dir.join("t.csv");
        let doc = TableDoc {
            rows: vec![vec!["中文".to_string()]],
            delimiter: ",".to_string(),
            encoding: "auto".to_string(),
            ..Default::default()
        };
        let saved = save_csv(path.to_string_lossy().to_string(), doc, "utf-8".into(), true, None).unwrap();
        assert_eq!(saved.encoding, "utf-8-bom");
        assert!(fs::read(&path).unwrap().starts_with(&[0xEF, 0xBB, 0xBF]));
        // 第二次以“无 BOM 的 UTF-8”保存后，doc.encoding 应回到 utf-8
        let saved2 = save_csv(path.to_string_lossy().to_string(), saved, "utf-8".into(), false, None).unwrap();
        assert_eq!(saved2.encoding, "utf-8");
        assert!(!fs::read(&path).unwrap().starts_with(&[0xEF, 0xBB, 0xBF]));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_targets_only_touches_snapshots_and_temp_files() {
        let dir = fresh_temp_dir("cleanup");
        fs::create_dir_all(dir.join("snapshots")).unwrap();
        fs::write(dir.join("snapshots").join("snap_1.snap"), b"x").unwrap();
        fs::write(dir.join("snapshots").join(".snap_2.123.0.tmp"), b"tmp").unwrap();
        fs::write(dir.join("snapshots").join("readme.txt"), b"keep").unwrap();
        fs::write(dir.join(".write_test"), b"").unwrap();
        fs::write(dir.join(".config.json.123.0.tmp"), b"tmp").unwrap();
        fs::write(dir.join("config.json"), b"{}").unwrap();
        fs::write(dir.join("用户表格.csv"), b"a,b").unwrap();
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub").join("keep.snap"), b"keep").unwrap();

        let targets = cleanup_targets(&dir);
        let names: Vec<String> = targets.iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names.len(), 4, "实际命中：{:?}", names);
        assert!(names.contains(&"snap_1.snap".to_string()));
        assert!(names.contains(&".snap_2.123.0.tmp".to_string()));
        assert!(names.contains(&".write_test".to_string()));
        assert!(names.contains(&".config.json.123.0.tmp".to_string()));
        assert!(!names.contains(&"config.json".to_string()));
        assert!(!names.contains(&"用户表格.csv".to_string()));
        assert!(!names.contains(&"readme.txt".to_string()));
        assert!(!names.contains(&"keep.snap".to_string()));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cleanup_targets_missing_directory_is_empty() {
        let dir = fresh_temp_dir("cleanup_missing");
        let targets = cleanup_targets(&dir.join("not_there"));
        assert!(targets.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn parse_csv_limited_enforces_row_and_cell_limits() {
        let text = "a,b\n1,2\n";
        let rows = parse_csv_text_limited(text, b',', 2, 4).unwrap();
        assert_eq!(rows, vec![vec!["a", "b"], vec!["1", "2"]]);
        let row_err = parse_csv_text_limited(text, b',', 1, 10).unwrap_err();
        assert!(row_err.contains("行数"), "{}", row_err);
        let cell_err = parse_csv_text_limited(text, b',', 10, 3).unwrap_err();
        assert!(cell_err.contains("单元格"), "{}", cell_err);
    }

    #[test]
    fn csv_size_guard_rejects_before_reading_whole_file() {
        let dir = fresh_temp_dir("csv_guard");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("big.csv");
        fs::write(&path, b"0123456789").unwrap();
        let err = read_csv_bytes_limited(&path, 5).unwrap_err();
        assert!(err.contains("超过安全上限"), "{}", err);
        let bytes = read_csv_bytes_limited(&path, 10).unwrap();
        assert_eq!(bytes, b"0123456789");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn excel_area_guard_handles_boundary_and_overflow() {
        assert!(check_excel_area(1000, 2000).is_ok());
        assert!(check_excel_area(1_048_576, 16_384).is_err());
        assert!(check_excel_area(usize::MAX, 2).is_err());
    }

    #[test]
    fn collect_excel_rows_streams_sparse_cells_and_rejects_far_cells() {
        let cells = vec![
            calamine::Cell::new((4, 1), calamine::DataRef::SharedString("x")),
            calamine::Cell::new((0, 0), calamine::DataRef::Empty),
        ];
        let mut iter = cells.into_iter();
        let rows = collect_excel_rows(
            || Ok::<Option<calamine::Cell<calamine::DataRef<'_>>>, String>(iter.next()),
            "S",
        ).unwrap();
        assert_eq!(rows.len(), 5);
        assert_eq!(rows[4][1], "x");
        assert_eq!(rows[0][0], "");

        let far = vec![calamine::Cell::new((1_048_575, 16_383), calamine::DataRef::SharedString("x"))];
        let mut iter = far.into_iter();
        let err = collect_excel_rows(
            || Ok::<Option<calamine::Cell<calamine::DataRef<'_>>>, String>(iter.next()),
            "S",
        ).unwrap_err();
        assert!(err.contains("范围过大"), "{}", err);
    }
}
