// 简表 主逻辑 —— 虚拟滚动表格 / 多页签 / CSV 编辑、Excel 只读预览
const invoke = window.__TAURI__.core.invoke;
const $ = (id) => document.getElementById(id);

// 主题 value → 中文显示名（沿用原版主题名；键名保持不变，旧配置无需迁移）
// 7 套配色：纯净素白 / 护眼米黄 / 淡豆沙绿 / 淡中国红 / 沉敛暗紫 / 深邃暗黑 / 墨绿护眼；另加「跟随系统」
// 跟随系统：浅色用「纯净素白」，深色用「深邃暗黑」
const THEME_NAMES = {
  white:'纯净素白', black:'深邃暗黑', yellow:'护眼米黄', green:'淡豆沙绿',
  chinared:'淡中国红', purple:'沉敛暗紫', inkgreen:'墨绿护眼',
};
// 设置页主题区顺序：跟随系统 + 老版简记 7 套配色
const THEME_PREVIEW_ORDER = ['follow', 'white', 'yellow', 'green', 'chinared', 'purple', 'black', 'inkgreen'];
// 迷你窗口缩略图：标题栏 / 工具条 / 表格网格 / 状态栏，颜色全部继承卡片上的 data-theme 变量
function themeMiniWindowHtml() {
  return '<span class="tp-win">'
    + '<span class="tp-title"><i></i><i></i><i></i></span>'
    + '<span class="tp-toolbar"><u></u><u></u><u></u></span>'
    + '<span class="tp-grid">'
    + '<b class="th"></b><b class="th"></b><b class="th"></b>'
    + '<b></b><b></b><b></b>'
    + '<b></b><b class="on"></b><b></b>'
    + '<b></b><b></b><b></b>'
    + '</span>'
    + '<span class="tp-status"></span>'
    + '</span>';
}
function themeCardHtml(v) {
  const label = v === 'follow' ? '跟随系统' : (THEME_NAMES[v] || v);
  const preview = v === 'follow'
    ? '<span class="theme-preview theme-preview-follow" aria-hidden="true">'
      + '<span class="tp-half" data-theme="white">' + themeMiniWindowHtml() + '</span>'
      + '<span class="tp-half" data-theme="black">' + themeMiniWindowHtml() + '</span></span>'
    : '<span class="theme-preview" data-theme="' + v + '" aria-hidden="true">' + themeMiniWindowHtml() + '</span>';
  return '<button type="button" class="theme-card" data-v="' + v + '" title="' + label + '" aria-pressed="false">'
    + preview + '<span class="theme-card-name">' + label + '</span></button>';
}
const EMPTY_SET = new Set();

// 字体下拉只显示能显示中文的字体：名字含中日韩汉字，或属于常见中文字体的英文别名。
// 与简记 isCjkFont 保持一致（后端已过滤，这里做前端双保险）。
function isCjkFont(name) {
  if (/[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/.test(name)) return true;
  const low = name.toLowerCase();
  return ['yahei','simsun','simhei','simkai','simfang','dengxian','kaiti','fangsong',
    'source han','noto sans cjk','noto serif cjk','noto sans sc','noto serif sc',
    'wenquanyi','mingliu','pmingliu'].some(a => low.includes(a));
}

// ============ 全局配置 ============
const cfg = {
  theme: 'follow', followSystem: true, fontFamily: 'Microsoft YaHei', fontSize: 13,
  csvEncoding: 'auto', csvDelim: ',', csvBom: true, recentLimit: 10, recentFiles: [],
};

// 每个页签：{ id, path, doc(TableDoc), dirty, name }
// doc = { path, rows, delimiter, encoding, size, readonly, sheet, sheets, source }
let tabs = [];
let activeTab = 0;
let tabSeq = 0;
let sel = { r: 0, c: 0 };          // 焦点单元格（选区终点）
let selAnchor = { r: 0, c: 0 };    // 选区锚点（拖拽起点），与 sel 相同即为单选
let dragging = false;              // 是否正在左键拖拽框选
let dragPointer = null;            // 框选期间指针位置 { x, y }（视口坐标，可移到窗口外）
let dragOrigin = null;             // 框选起点 { x, y }，用于判断是否真的移动过
let dragMoved = false;             // 按下后是否移动超过阈值，避免贴边单击误触发自动滚动
let dragScrollRaf = 0;             // 框选自动滚动的 rAF 句柄
const DRAG_SCROLL_EDGE = 28;       // 指针进入视口边缘多少像素内开始自动滚动
const DRAG_SCROLL_MAX = 28;        // 自动滚动每帧最大像素数
let editing = null;                 // 正在编辑的 input
let fontsCache = null;

// ===== 查找状态 =====
const findState = {
  open: false,
  query: '',
  hits: [],        // [{r,c}]，当前文档全部命中位置
  idx: -1,         // 当前命中下标
};
// 排序状态按文档存：doc._sort = {col, dir}  dir: 1 升序 / -1 降序
// 查找/统计不改动底层 rows，纯前端能力。

// ===== 撤销/重做历史（按页签独立，最多 50 步） =====
// 不再每次操作深拷贝整张表：只记录本次改动的行/列/行序。
// 单元格编辑只复制被改动的那几行；插入/删除行列只存增删的行列；排序只存行对象引用顺序。
// 撤销/重做时原地恢复行数组内容，保证行对象身份不变，排序记录里的行引用始终有效。
const MAX_HISTORY = 50;
const tabHistories = new Map();   // tab.id -> { undo: [], redo: [] }
function histFor(tab) {
  if (!tab) return null;
  let h = tabHistories.get(tab.id);
  if (!h) { h = { undo: [], redo: [] }; tabHistories.set(tab.id, h); }
  return h;
}
function historyBase() {
  return { selBefore: { ...sel }, selAnchorBefore: { ...selAnchor } };
}
function pushHistory(entry) {
  const doc = curDoc(), tab = curTab();
  if (!doc || !tab || !entry) return;
  const h = histFor(tab);
  h.undo.push(entry);
  if (h.undo.length > MAX_HISTORY) h.undo.shift();
  h.redo.length = 0;
}
// 由“改动前后的行快照”生成一条历史记录；beforeMap/afterMap: Map<行号, 字符串数组|null>
function makeRowsEntry(base, rowCountBefore, rowCountAfter, beforeMap, afterMap) {
  const rows = [];
  const seen = new Set();
  for (const r of [...beforeMap.keys(), ...afterMap.keys()]) {
    if (seen.has(r)) continue;
    seen.add(r);
    const before = beforeMap.has(r) ? beforeMap.get(r) : null;
    const after = afterMap.has(r) ? afterMap.get(r) : null;
    if (before === null && after === null) continue;
    if (before && after && before.length === after.length && before.every((v, i) => v === after[i])) continue;
    rows.push({ r, before, after });
  }
  if (!rows.length && rowCountBefore === rowCountAfter) return null;
  return { type: 'rows', rowCountBefore, rowCountAfter, rows, ...base };
}
function restoreRowInPlace(row, snap) {
  row.length = 0;
  for (let i = 0; i < snap.length; i++) {
    const v = snap[i];
    row.push(typeof v === 'string' ? v : (v == null ? '' : String(v)));
  }
}
function applyHistoryEntry(doc, entry, toAfter) {
  if (!doc || !entry) return;
  if (entry.type === 'rows') {
    const targetCount = toAfter ? entry.rowCountAfter : entry.rowCountBefore;
    if (doc.rows.length > targetCount) doc.rows.length = targetCount;
    while (doc.rows.length < targetCount) doc.rows.push([]);
    for (const item of entry.rows) {
      const snap = toAfter ? item.after : item.before;
      const r = item.r;
      if (snap === null) continue;   // 该行在此状态下不存在（新增行在撤销时已随行数截掉）
      while (doc.rows.length <= r) doc.rows.push([]);
      let row = doc.rows[r];
      if (!Array.isArray(row)) { row = []; doc.rows[r] = row; }
      restoreRowInPlace(row, snap);
    }
    doc._colOffsets = null;
    invalidateCols(doc);
    return;
  }
  if (entry.type === 'rowInsert') {
    if (toAfter) doc.rows.splice(entry.at, 0, entry.row);
    else doc.rows.splice(entry.at, 1);
    doc._colOffsets = null; invalidateCols(doc);
    return;
  }
  if (entry.type === 'rowDelete') {
    if (toAfter) {
      doc.rows.splice(entry.at, entry.removed.length);
      if (!doc.rows.length) doc.rows.push([]);
    } else {
      if (entry.pushedEmpty && doc.rows.length) doc.rows.pop();   // 去掉删除全部行后的空占位行
      doc.rows.splice(entry.at, 0, ...entry.removed);
    }
    doc._colOffsets = null; invalidateCols(doc);
    return;
  }
  if (entry.type === 'colInsert') {
    const rows = doc.rows;
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r];
      if (!Array.isArray(row)) continue;
      const oldLen = entry.oldLens[r];
      if (oldLen == null || oldLen < 0) continue;
      if (toAfter) {
        if (oldLen <= entry.at) row.push('');
        else row.splice(entry.at, 0, '');
      } else {
        if (oldLen <= entry.at) { if (row.length > oldLen) row.length = oldLen; }
        else row.splice(entry.at, 1);
      }
    }
    const w = toAfter ? entry.widthsAfter : entry.widthsBefore;
    doc._colWidths = Array.isArray(w) ? w.slice() : null;
    doc._colOffsets = null; invalidateCols(doc);
    return;
  }
  if (entry.type === 'colDelete') {
    const rows = doc.rows;
    if (toAfter) {
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        row.splice(entry.at, entry.n);
        ensureRowLen(row, 1);
      }
    } else {
      for (let r = 0; r < rows.length; r++) {
        const row = rows[r];
        if (!Array.isArray(row)) continue;
        const oldLen = entry.oldLens[r];
        if (oldLen == null || oldLen < 0) continue;
        const actual = oldLen > entry.at ? Math.min(entry.n, oldLen - entry.at) : 0;
        const baseLen = oldLen - actual;
        if (row.length > baseLen) row.length = baseLen;
        while (row.length < baseLen) row.push('');
        if (actual > 0) {
          const vals = new Array(actual);
          for (let k = 0; k < actual; k++) {
            const v = entry.removedCols[k][r];
            vals[k] = typeof v === 'string' ? v : (v == null ? '' : String(v));
          }
          row.splice(entry.at, 0, ...vals);
        }
      }
    }
    const w = toAfter ? entry.widthsAfter : entry.widthsBefore;
    doc._colWidths = Array.isArray(w) ? w.slice() : null;
    doc._colOffsets = null; invalidateCols(doc);
    return;
  }
  if (entry.type === 'order') {
    const st = toAfter ? entry.afterSort : entry.beforeSort;
    const backup = toAfter ? entry.afterBackup : entry.beforeBackup;
    doc.rows = (toAfter ? entry.afterRows : entry.beforeRows).slice();
    doc._sort = st ? { ...st } : null;
    doc._sortBackup = backup || null;
    doc._colOffsets = null; invalidateCols(doc);
    return;
  }
}
function restoreHistorySel(entry) {
  if (!entry || !entry.selBefore) return;
  const doc = curDoc();
  if (!doc) return;
  sel = { ...entry.selBefore };
  selAnchor = { ...(entry.selAnchorBefore || entry.selBefore) };
  const nRows = Math.max(viewRows(doc), 1);
  const nCols = Math.max(viewCols(doc), 1);
  sel.r = Math.max(0, Math.min(nRows - 1, sel.r));
  sel.c = Math.max(0, Math.min(nCols - 1, sel.c));
  selAnchor.r = Math.max(0, Math.min(nRows - 1, selAnchor.r));
  selAnchor.c = Math.max(0, Math.min(nCols - 1, selAnchor.c));
}
function clearFindHits() { findState.hits = []; findState.idx = -1; updateFindCount(); }
function doUndo() {
  const tab = curTab();
  if (!tab || !curDoc()) return;
  if (editing) finishEdit(true);
  const h = histFor(tab);
  if (!h || !h.undo.length) { toast('没有可撤销的操作'); return; }
  const entry = h.undo.pop();
  applyHistoryEntry(curDoc(), entry, false);
  h.redo.push(entry);
  restoreHistorySel(entry);
  markDirty(true); clearFindHits(); renderGrid(); updateSelStatus();
  toast('已撤销');
}
function doRedo() {
  const tab = curTab();
  if (!tab || !curDoc()) return;
  if (editing) finishEdit(true);
  const h = histFor(tab);
  if (!h || !h.redo.length) { toast('没有可重做的操作'); return; }
  const entry = h.redo.pop();
  applyHistoryEntry(curDoc(), entry, true);
  h.undo.push(entry);
  restoreHistorySel(entry);
  markDirty(true); clearFindHits(); renderGrid(); updateSelStatus();
  toast('已重做');
}

// ===== 列宽（每列可拖动，默认 COL_W） =====
// doc._colWidths[c] = 该列像素宽；doc._colOffsets = 前缀和缓存，改列宽时置 null 重建
function ensureWidths(doc, maxCols) {
  if (!doc._colWidths || !Array.isArray(doc._colWidths)) doc._colWidths = [];
  for (let c = doc._colWidths.length; c < maxCols; c++) doc._colWidths[c] = COL_W;
}
function getOffsets() {
  const doc = curDoc();
  if (!doc) return [0];
  const maxCols = viewCols(doc);
  ensureWidths(doc, maxCols);
  if (!doc._colOffsets || doc._colOffsets.length !== maxCols + 1) {
    const off = new Array(maxCols + 1); off[0] = 0;
    for (let c = 0; c < maxCols; c++) off[c + 1] = off[c] + doc._colWidths[c];
    doc._colOffsets = off;
  }
  return doc._colOffsets;
}
function colW(c) {
  const doc = curDoc();
  const w = doc && doc._colWidths && doc._colWidths[c];
  return typeof w === 'number' ? w : COL_W;
}
function colLeft(c) { const off = getOffsets(); return off[Math.min(c, off.length - 1)] || 0; }

// ===== 列宽拖拽状态 =====
let colResize = null;   // { col, startX, startW }
function onColResizeMove(e) {
  if (!colResize) return;
  const doc = curDoc();
  if (!doc) return;
  ensureWidths(doc, viewCols(doc));
  const w = Math.max(40, Math.round(colResize.startW + (e.clientX - colResize.startX)));
  doc._colWidths[colResize.col] = w;
  doc._colOffsets = null;
  renderGrid();
}
function onColResizeEnd() {
  if (!colResize) return;
  colResize = null;
  document.body.classList.remove('resizing-col');
}

// 相对网格内容区 x（已减 ROWHEAD_W）→ 所在列下标
function colAtX(x) {
  const off = getOffsets();
  if (x <= 0) return 0;
  let lo = 0, hi = off.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (off[mid] <= x) lo = mid; else hi = mid - 1; }
  return Math.min(lo, Math.max(0, off.length - 2));
}

// ===== 冻结首列（视图偏好，localStorage 记忆） =====
let freezeFirstCol = false;
try { freezeFirstCol = localStorage.getItem('jianbiao.freezeFirst') === '1'; } catch (e) {}
function toggleFreezeFirst() {
  freezeFirstCol = !freezeFirstCol;
  try { localStorage.setItem('jianbiao.freezeFirst', freezeFirstCol ? '1' : '0'); } catch (e) {}
  const btn = $('btn-freeze');
  if (btn) btn.classList.toggle('on', freezeFirstCol);
  toast(freezeFirstCol ? '已冻结首列' : '已取消冻结');
  renderGrid();
}

// 复制粘贴用隐藏 textarea 承接系统剪贴板（Tauri WebView 下 navigator.clipboard 常无权限，
// 而 document.execCommand('copy'/'paste') 在 WebView2/WebKit 里可靠）
let clipPad = null;
function getClipPad() {
  if (clipPad) return clipPad;
  clipPad = document.createElement('textarea');
  clipPad.id = 'clip-pad';
  clipPad.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0;';
  document.body.appendChild(clipPad);
  return clipPad;
}

// ============ 工具 ============
function toast(msg, ms = 2200) {
  const t = $('toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
}
function fmtSize(b) {
  b = b || 0;
  if (b < 1024) return b + ' B';
  if (b < 1024*1024) return (b/1024).toFixed(1) + ' KB';
  return (b/1024/1024).toFixed(1) + ' MB';
}
const COL_W = 110, ROW_H = 24, HEAD_H = 24, ROWHEAD_W = 52;
// 空白表至少铺满可视区的默认行列数（仅影响显示/编辑，不写入文件）
const BLANK_ROWS = 200, BLANK_COLS = 26;
function isBlankDoc(doc) { return !!(doc && doc.source === 'csv' && !doc.path && !doc.readonly); }
function viewRows(doc) {
  const n = doc && Array.isArray(doc.rows) ? doc.rows.length : 0;
  return isBlankDoc(doc) ? Math.max(n, BLANK_ROWS) : n;
}
function viewCols(doc) {
  if (!doc) return 0;
  // 列数缓存：原实现每次 renderGrid 都全表扫描求最大列数，100 万行时每帧多花 20-40ms。
  // 借鉴简记「按需计算 + 脏标记」思路：仅在文档结构变化时重算，其余帧 O(1) 读取。
  const base = isBlankDoc(doc) ? BLANK_COLS : 0;
  if (doc._colsDirty || doc._colsMax == null) {
    let m = 0;
    if (Array.isArray(doc.rows)) for (const r of doc.rows) if (Array.isArray(r) && r.length > m) m = r.length;
    doc._colsMax = Math.max(m, base);
    doc._colsDirty = false;
  }
  return doc._colsMax;
}
// 文档列结构可能变化时调用（编辑/恢复/加载后），使列数缓存失效
function invalidateCols(doc) { if (doc) doc._colsDirty = true; }

function colName(c) {
  let s = '';
  c += 1;
  while (c > 0) { c--; s = String.fromCharCode(65 + c % 26) + s; c = Math.floor(c / 26); }
  return s;
}
// 选区矩形（归一化：行列从小到大）
function selBounds() {
  return {
    r1: Math.min(selAnchor.r, sel.r), r2: Math.max(selAnchor.r, sel.r),
    c1: Math.min(selAnchor.c, sel.c), c2: Math.max(selAnchor.c, sel.c),
  };
}
function isSingleSel() { return selAnchor.r === sel.r && selAnchor.c === sel.c; }
function isCellInSel(r, c) {
  const b = selBounds();
  return r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2;
}
function tabName(t) { return t.name || (t.doc && t.doc.path ? t.doc.path.split(/[\\/]/).pop() : '未命名'); }
function curTab() { return tabs[activeTab]; }
function curDoc() { return curTab() ? curTab().doc : null; }

// 空白页签编号：总是取当前未被占用的最小正整数（关掉「未命名1」后新建会重新用 1）
function nextUntitledNo() {
  const used = new Set();
  for (const t of tabs) if (t && t.untitledNo) used.add(t.untitledNo);
  let n = 1;
  while (used.has(n)) n++;
  return n;
}
function makeTab(doc, name, untitledNo) {
  return { id: ++tabSeq, doc, dirty: false, untitledNo: untitledNo || 0,
    name: name || (doc && doc.path ? doc.path.split(/[\\/]/).pop() : '未命名') };
}
// 给没有磁盘路径的页签分配「未命名N」名字（恢复快照/新建空白表时用）
function nameUntitledTab(tab) {
  if (!tab || (tab.doc && tab.doc.path)) return tab;
  const no = nextUntitledNo();
  tab.untitledNo = no;
  tab.name = '未命名' + no;
  return tab;
}

// ============ 主题 ============
// 首屏 paint 缓存：applyTheme() 把最终主题同步写进 localStorage，
// 由 theme-boot.js 下次启动在样式表之前同步读回，使第一帧就是正确配色。
// 键名/字段必须与 theme-boot.js 一致；这里只写不读。
const PAINT_CACHE_KEY = 'jianbiao.paint.v1';
function savePaintCache() {
  try {
    localStorage.setItem(PAINT_CACHE_KEY, JSON.stringify({
      theme: cfg.theme, followSystem: cfg.theme === 'follow',
    }));
  } catch (e) { /* localStorage 不可用时退回默认主题，不影响功能 */ }
}
function applyTheme() {
  let theme = cfg.theme;
  if (theme === 'follow') {
    theme = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'black' : 'white';
  }
  document.documentElement.dataset.theme = theme;
  const sb = $('sb-theme');
  if (sb) sb.textContent = cfg.theme === 'follow' ? '跟随系统' : (THEME_NAMES[cfg.theme] || cfg.theme);
  // 字体/字号作用于网格单元格
  document.documentElement.style.setProperty('--grid-font', `"${cfg.fontFamily}", "Microsoft YaHei", sans-serif`);
  document.documentElement.style.setProperty('--grid-size', cfg.fontSize + 'px');
  savePaintCache();
}
// 跟随系统时，系统明暗切换后同步更新主题与缓存
window.matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  if (cfg.theme === 'follow') applyTheme();
});

// ============ 页签 ============
function renderTabs() {
  const bar = $('tabbar');
  bar.innerHTML = '';
  tabs.forEach((t, i) => {
    const el = document.createElement('div');
    el.className = 'tab' + (i === activeTab ? ' active' : '');
    const name = tabName(t);
    el.innerHTML = `<span class="tab-title" title="${escapeHtml(name)}">` +
                   `<span class="tab-name">${escapeHtml(name)}</span>` +
                   (t.dirty ? `<span class="tab-dirty" title="未保存">*</span>` : '') +
                   `</span>` +
                   `<span class="tab-close" data-close="${i}" title="关闭">×</span>`;
    el.addEventListener('click', (e) => {
      if (e.target.dataset.close !== undefined) { closeTab(parseInt(e.target.dataset.close)); return; }
      switchTab(i);
    });
    bar.appendChild(el);
  });
  const add = document.createElement('div');
  add.className = 'tab-add'; add.textContent = '+'; add.title = '新建空白表';
  add.addEventListener('click', () => newBlankTab());
  bar.appendChild(add);
}

function newBlankTab() {
  const doc = {
    path: '', rows: [['']], delimiter: cfg.csvDelim, encoding: cfg.csvEncoding,
    size: 0, readonly: false, sheet: '', sheets: [], source: 'csv',
  };
  const no = nextUntitledNo();
  tabs.push(makeTab(doc, '未命名' + no, no));
  switchTab(tabs.length - 1);
}

function switchTab(i) {
  if (i < 0 || i >= tabs.length) return;
  // 切换文档前先把正在编辑的单元格提交到模型，避免编辑态残留与屏幕/数据不一致
  finishEdit();
  activeTab = i;
  sel = { r: 0, c: 0 }; selAnchor = { r: 0, c: 0 }; resetDrag();
  // 归零滚动位置：否则大表滚到底后切到小表，startRow > rowCount 导致一行都不渲染（空白页）
  const host = $('grid-scroll');
  if (host) { host.scrollTop = 0; host.scrollLeft = 0; }
  renderTabs(); renderSheetBar(); renderGrid(); refreshStatus(); refreshTitle();
}

function closeTab(i) {
  if (i < 0 || i >= tabs.length) return;
  const t = tabs[i];
  if (t.dirty && !confirm(`「${tabName(t)}」有未保存的修改，确定关闭吗？`)) return;
  finishEdit();
  tabHistories.delete(t.id);
  tabs.splice(i, 1);
  if (tabs.length === 0) { newBlankTab(); writeSnapshotNow(); return; }
  if (i < activeTab) activeTab--;
  else if (i === activeTab) activeTab = Math.min(i, tabs.length - 1);
  activeTab = Math.max(0, activeTab);
  sel = { r: 0, c: 0 }; selAnchor = { r: 0, c: 0 }; resetDrag();
  renderTabs(); renderSheetBar(); renderGrid(); refreshStatus(); refreshTitle();
  writeSnapshotNow();   // 关掉脏页签后同步刷新快照，避免旧快照里还留着已关闭的表格
}

// ============ 虚拟滚动网格 ============
// 只渲染可视区行 + 缓冲行，支撑十万行不卡
function renderGrid() {
  // 编辑中若发生滚动/resize 触发重绘：先把编辑值提交到模型（skipRender 避免递归），
  // 否则 content.innerHTML='' 会销毁正在编辑的 input，导致屏幕显示旧值而数据是新值。
  if (editing) finishEdit(true);
  const doc = curDoc();
  const host = $('grid-scroll');
  if (!doc || !Array.isArray(doc.rows)) {
    $('grid-empty').classList.remove('hidden');
    $('grid-content').innerHTML = '';
    return;
  }
  $('grid-empty').classList.add('hidden');

  const rows = doc.rows;
  const maxCols = viewCols(doc);
  const rowCount = viewRows(doc);
  const offsets = getOffsets();                       // 列宽前缀和：offsets[c] = 第 c 列左边缘
  const totalW = ROWHEAD_W + (offsets[maxCols] || maxCols * COL_W);
  const totalH = HEAD_H + rowCount * ROW_H;

  const spacer = $('grid-spacer');
  spacer.style.width = totalW + 'px';
  spacer.style.height = totalH + 'px';

  // 查找命中集合：虚拟滚动下每个单元格 O(1) 判断是否高亮，避免逐个遍历 hits
  const findHitSet = (findState.open && findState.hits.length)
    ? new Set(findState.hits.map(h => h.r * 100000 + h.c)) : EMPTY_SET;

  const scrollTop = host.scrollTop;
  const scrollLeft = host.scrollLeft;
  const viewH = host.clientHeight || 600;
  const viewW = host.clientWidth || 1000;
  // 可视区行范围 + 上下各 8 行缓冲；上界钳制防止切到小表 startRow>rowCount 渲染空白
  const startRow = Math.min(Math.max(0, Math.floor((scrollTop - HEAD_H) / ROW_H) - 8), rowCount);
  const endRow = Math.min(rowCount, Math.ceil((scrollTop - HEAD_H + viewH) / ROW_H) + 8);
  // 横向虚拟化：只渲染可视列 + 左右各 2 列缓冲。2 万列时不再生成数万个 DOM 节点。
  // 列宽不等：用前缀和 + 二分定位可视列区间。
  const relX = scrollLeft - ROWHEAD_W;
  let startCol = Math.min(Math.max(0, colAtX(relX) - 2), maxCols);
  let endCol = startCol;
  while (endCol < maxCols && offsets[endCol] < relX + viewW) endCol++;
  endCol = Math.min(maxCols, endCol + 2);
  // 冻结首列：c=0 额外渲染并 sticky 钉在左侧；startCol 仍按视口算（远处滚动也要渲染视口内列）。
  // 因 DOM 里多了一个固定列占 colW(0)，占位宽度要减去它，保证其余列水平位置不变。
  const frozen = freezeFirstCol && maxCols > 0;
  const colSkip = Math.max(0, (offsets[startCol] || 0) - (frozen ? colW(0) : 0));

  const sb = selBounds();  // 缓存选区边界，避免在每个单元格里重复调用
  const frag = document.createDocumentFragment();
  const sortState = doc._sort || { col: -1, dir: 0 };

  // 列宽拖拽手柄：贴在每个表头右缘，拖动改 doc._colWidths[c]
  const makeGrip = (c) => {
    const grip = document.createElement('span');
    grip.className = 'col-resize-grip'; grip.dataset.col = c;
    grip.title = '拖动调整列宽';
    return grip;
  };
  // 冻结列：position:sticky 钉在 ROWHEAD_W 处，z-index 高于普通单元格，盖住滚动经过的内容
  const freezeStyle = (el, w) => {
    el.style.position = 'sticky'; el.style.left = ROWHEAD_W + 'px'; el.style.zIndex = '5';
    el.classList.add('frozen-col');
  };
  const makeHead = (c, isFrozen) => {
    const h = document.createElement('div');
    const w = colW(c);
    h.className = 'grid-colhead' + (c >= sb.c1 && c <= sb.c2 ? ' active' : '') + (isFrozen ? ' frozen-col' : '');
    h.style.width = w + 'px'; h.style.height = HEAD_H + 'px'; h.style.lineHeight = (HEAD_H - 1) + 'px';
    h.dataset.col = c;
    const label = document.createElement('span');
    label.className = 'col-label'; label.textContent = colName(c);
    h.appendChild(label);
    if (sortState.col === c && sortState.dir !== 0) {
      const ind = document.createElement('span');
      ind.className = 'sort-ind';
      ind.textContent = sortState.dir > 0 ? '▲' : '▼';
      h.appendChild(ind);
    }
    h.appendChild(makeGrip(c));
    if (isFrozen) freezeStyle(h, w);
    return h;
  };
  const makeCell = (r, c, isFrozen) => {
    const cell = document.createElement('div');
    let cls = 'grid-cell';
    if (doc.readonly) cls += ' readonly';
    if (r >= sb.r1 && r <= sb.r2 && c >= sb.c1 && c <= sb.c2) cls += ' in-range';
    if (r === sel.r && c === sel.c) cls += ' sel';
    if (findState.open && findState.hits.length && findHitSet.has(r * 100000 + c)) {
      cls += ' find-hit';
      if (findState.idx >= 0 && findState.hits[findState.idx] &&
          findState.hits[findState.idx].r === r && findState.hits[findState.idx].c === c) cls += ' find-cur';
    }
    const cells = rows[r] || [];
    const raw = cells[c];
    const val = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
    if (!doc.readonly && val.trim() !== '' && /^-?\d+(\.\d+)?$/.test(val.trim())) cls += ' num';
    if (isFrozen) cls += ' frozen-col';
    cell.className = cls;
    const w = colW(c);
    cell.style.width = w + 'px'; cell.style.height = ROW_H + 'px'; cell.style.lineHeight = (ROW_H - 1) + 'px';
    cell.textContent = val;
    cell.dataset.row = r; cell.dataset.col = c;
    cell.title = val;
    if (isFrozen) freezeStyle(cell, w);
    return cell;
  };

  // 表头行（sticky top）
  const headRow = document.createElement('div');
  headRow.className = 'grid-row';
  headRow.style.position = 'sticky'; headRow.style.top = '0'; headRow.style.zIndex = '3';
  headRow.style.height = HEAD_H + 'px';
  const corner = document.createElement('div');
  corner.className = 'grid-corner'; corner.style.width = ROWHEAD_W + 'px'; corner.style.height = HEAD_H + 'px';
  corner.style.position = 'sticky'; corner.style.left = '0'; corner.style.zIndex = '6';
  headRow.appendChild(corner);
  // 冻结首列的表头（钉在行号右侧）
  if (frozen) headRow.appendChild(makeHead(0, true));
  if (colSkip > 0) {
    const skip = document.createElement('div');
    skip.className = 'grid-colskip'; skip.style.width = colSkip + 'px'; skip.style.height = HEAD_H + 'px';
    skip.style.flex = 'none';
    headRow.appendChild(skip);
  }
  for (let c = startCol; c < endCol; c++) headRow.appendChild(makeHead(c, false));
  frag.appendChild(headRow);

  // 数据行容器：用上边距把首个可视行放到真实的滚动位置
  const dataBox = document.createElement('div');
  dataBox.className = 'grid-databox';
  dataBox.style.paddingTop = (startRow * ROW_H) + 'px';
  for (let r = startRow; r < endRow; r++) {
    const rowEl = document.createElement('div');
    rowEl.className = 'grid-row';
    rowEl.style.height = ROW_H + 'px';
    rowEl.dataset.row = r;
    // 行号（sticky left）
    const rh = document.createElement('div');
    rh.className = 'grid-rowhead' + (r >= sb.r1 && r <= sb.r2 ? ' active' : '');
    rh.style.width = ROWHEAD_W + 'px'; rh.style.height = ROW_H + 'px'; rh.style.lineHeight = (ROW_H - 1) + 'px';
    rh.textContent = (r + 1); rh.dataset.row = r; rh.style.zIndex = '4';
    rowEl.appendChild(rh);
    if (frozen) rowEl.appendChild(makeCell(r, 0, true));
    if (colSkip > 0) {
      const skip = document.createElement('div');
      skip.className = 'grid-colskip'; skip.style.width = colSkip + 'px'; skip.style.height = ROW_H + 'px';
      skip.style.flex = 'none';
      rowEl.appendChild(skip);
    }
    for (let c = startCol; c < endCol; c++) rowEl.appendChild(makeCell(r, c, false));
    dataBox.appendChild(rowEl);
  }
  frag.appendChild(dataBox);

  const content = $('grid-content');
  content.innerHTML = '';
  content.appendChild(frag);
  // 网格字体
  content.style.fontFamily = 'var(--grid-font, sans-serif)';
  content.style.fontSize = 'var(--grid-size, 13px)';
  applyGridFont();
}

function applyGridFont() {
  const content = $('grid-content');
  if (!content) return;
  content.style.fontFamily = `"${cfg.fontFamily}", "Microsoft YaHei", sans-serif`;
  content.style.fontSize = cfg.fontSize + 'px';
}

// 网格滚动时重绘可视区（节流）
let gridScrollTimer = null;
function onGridScroll() {
  if (gridScrollTimer) return;
  gridScrollTimer = requestAnimationFrame(() => {
    gridScrollTimer = null;
    renderGrid();
  });
}

// 仅更新选区高亮（不重建 DOM），避免拖拽时光标下的单元格被销毁导致框选中断
function paintSelection() {
  const content = $('grid-content');
  if (!content) return;
  const b = selBounds();
  content.querySelectorAll('.grid-cell').forEach(cell => {
    const r = +cell.dataset.row, c = +cell.dataset.col;
    cell.classList.toggle('in-range', r >= b.r1 && r <= b.r2 && c >= b.c1 && c <= b.c2);
    cell.classList.toggle('sel', r === sel.r && c === sel.c);
  });
  content.querySelectorAll('.grid-colhead').forEach(h => {
    h.classList.toggle('active', (+h.dataset.col) >= b.c1 && (+h.dataset.col) <= b.c2);
  });
  content.querySelectorAll('.grid-rowhead').forEach(h => {
    h.classList.toggle('active', (+h.dataset.row) >= b.r1 && (+h.dataset.row) <= b.r2);
  });
}

// 停止框选自动滚动并清空指针状态；可由 resetDrag / mouseup / blur 调用
function stopDragAutoScroll() {
  if (dragScrollRaf) { cancelAnimationFrame(dragScrollRaf); dragScrollRaf = 0; }
  dragPointer = null;
  dragOrigin = null;
  dragMoved = false;
}

// 完整结束一次框选拖拽（切页签、失焦、松开鼠标时调用）
function resetDrag() {
  dragging = false;
  stopDragAutoScroll();
}

// 视口坐标 → 最近的可选单元格；指针拖出网格/窗口时钳制到可视区边缘，随自动滚动继续延伸
function cellAtPoint(clientX, clientY) {
  const doc = curDoc();
  const host = $('grid-scroll');
  if (!doc || !host) return null;
  const rect = host.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const minX = rect.left + ROWHEAD_W + 1;
  const maxX = Math.max(minX, rect.right - 1);
  const minY = rect.top + HEAD_H + 1;
  const maxY = Math.max(minY, rect.bottom - 1);
  const x = Math.min(Math.max(clientX, minX), maxX);
  const y = Math.min(Math.max(clientY, minY), maxY);
  const maxR = Math.max(0, viewRows(doc) - 1);
  const maxC = Math.max(0, viewCols(doc) - 1);
  const relY = host.scrollTop + (y - rect.top) - HEAD_H;
  const r = Math.min(maxR, Math.max(0, Math.floor(relY / ROW_H)));
  let c;
  // 冻结首列是 sticky 覆盖层，命中左缘时固定选第 0 列，避免按滚动偏移算到别的列
  if (freezeFirstCol && clientX <= rect.left + ROWHEAD_W + colW(0)) {
    c = 0;
  } else {
    const relX = host.scrollLeft + (x - rect.left) - ROWHEAD_W;
    c = Math.min(maxC, Math.max(0, colAtX(relX)));
  }
  return { r, c };
}

// 按当前指针位置更新选区终点（指针在网格外时也有效）
function applyDragSelection(clientX, clientY) {
  if (!dragging) return;
  const hit = cellAtPoint(clientX, clientY);
  if (hit) onCellOver(hit.r, hit.c);
}

// 框选自动滚动：每帧根据指针距网格上下/左右边缘的距离滚动，越靠边越快
function dragAutoScrollStep() {
  dragScrollRaf = 0;
  if (!dragging || !dragPointer) return;
  const host = $('grid-scroll');
  if (!host) { resetDrag(); return; }
  if (dragMoved) {
    const rect = host.getBoundingClientRect();
    const topEdge = rect.top + HEAD_H;
    const bottomEdge = rect.bottom;
    const leftEdge = rect.left + ROWHEAD_W;
    const rightEdge = rect.right;
    const edgeSpeed = (over) => Math.min(DRAG_SCROLL_MAX, Math.max(2, Math.ceil((over + 2) / 2)));
    let dx = 0, dy = 0;
    if (dragPointer.y > bottomEdge - DRAG_SCROLL_EDGE) {
      dy = edgeSpeed(dragPointer.y - (bottomEdge - DRAG_SCROLL_EDGE));
    } else if (dragPointer.y < topEdge + DRAG_SCROLL_EDGE) {
      dy = -edgeSpeed((topEdge + DRAG_SCROLL_EDGE) - dragPointer.y);
    }
    if (dragPointer.x > rightEdge - DRAG_SCROLL_EDGE) {
      dx = edgeSpeed(dragPointer.x - (rightEdge - DRAG_SCROLL_EDGE));
    } else if (dragPointer.x < leftEdge + DRAG_SCROLL_EDGE) {
      dx = -edgeSpeed((leftEdge + DRAG_SCROLL_EDGE) - dragPointer.x);
    }
    let scrolled = false;
    if (dy) {
      const before = host.scrollTop;
      host.scrollTop = Math.max(0, before + dy);
      if (host.scrollTop !== before) scrolled = true;
    }
    if (dx) {
      const before = host.scrollLeft;
      host.scrollLeft = Math.max(0, before + dx);
      if (host.scrollLeft !== before) scrolled = true;
    }
    if (scrolled) onGridScroll();
    applyDragSelection(dragPointer.x, dragPointer.y);
  }
  if (dragging) dragScrollRaf = requestAnimationFrame(dragAutoScrollStep);
}

function startDragAutoScroll() {
  if (!dragScrollRaf) dragScrollRaf = requestAnimationFrame(dragAutoScrollStep);
}

// 单元格 mousedown：设锚点、开始左键框选；双击进入编辑（CSV 非只读）
function onCellDown(r, c, e) {
  if (!curDoc() || !Number.isInteger(r) || !Number.isInteger(c)) return;
  finishEdit();
  selAnchor = { r, c };
  sel = { r, c };
  dragging = true;
  dragOrigin = { x: e.clientX, y: e.clientY };
  dragPointer = { x: e.clientX, y: e.clientY };
  dragMoved = false;
  updateSelStatus();
  paintSelection();
  const doc = curDoc();
  if (e.detail === 2 && doc && !doc.readonly) {
    resetDrag();
    startEdit(r, c);
    return;
  }
  startDragAutoScroll();
}

// 拖拽经过单元格：延伸选区终点
function onCellOver(r, c) {
  if (!dragging) return;
  if (sel.r === r && sel.c === c) return;
  sel = { r, c };
  updateSelStatus();
  paintSelection();
}

function updateSelStatus() {
  const sb = $('sb-sel');
  if (!sb) return;
  if (isSingleSel()) sb.textContent = colName(sel.c) + (sel.r + 1);
  else {
    const b = selBounds();
    sb.textContent = colName(b.c1) + (b.r1 + 1) + ':' + colName(b.c2) + (b.r2 + 1);
  }
  updateSelStat();
}

// 选中区域统计：非空计数、数字个数、求和、平均值（单选时不显示，避免噪音）
function updateSelStat() {
  const el = $('sb-stat');
  if (!el) return;
  if (isSingleSel()) { el.textContent = ''; return; }
  const doc = curDoc();
  if (!doc || !Array.isArray(doc.rows)) { el.textContent = ''; return; }
  const b = selBounds();
  let nonEmpty = 0, numCount = 0, sum = 0;
  for (let r = b.r1; r <= b.r2; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = b.c1; c <= b.c2; c++) {
      const raw = row[c];
      const v = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
      if (v.trim() === '') continue;
      nonEmpty++;
      const t = v.trim().replace(/,/g, '');
      if (/^-?\d+(\.\d+)?$/.test(t)) { numCount++; sum += parseFloat(t); }
    }
  }
  if (!nonEmpty) { el.textContent = ''; return; }
  const fmt = (n) => Number.isInteger(n) ? String(n) : (Math.round(n * 100) / 100).toString();
  let s = `计数 ${nonEmpty}`;
  if (numCount) s += ` ｜ 数值 ${numCount} ｜ 求和 ${fmt(sum)} ｜ 均值 ${fmt(sum / numCount)}`;
  el.textContent = s;
}

// 单元格编辑（仅 CSV）：浮出 input
function startEdit(r, c) {
  const doc = curDoc();
  if (!doc || doc.readonly) return;
  const content = $('grid-content');
  const val = (doc.rows[r] && doc.rows[r][c]) || '';
  const input = document.createElement('input');
  input.className = 'grid-cell-edit';
  input.value = val;
  input.style.left = (ROWHEAD_W + colLeft(c)) + 'px';
  input.style.top = (HEAD_H + r * ROW_H) + 'px';
  input.style.width = colW(c) + 'px';
  input.style.height = ROW_H + 'px';
  content.appendChild(input);
  editing = { r, c, input };
  input.focus(); input.select();
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finishEdit(); moveSel(1, 0); }
    else if (e.key === 'Tab') { e.preventDefault(); finishEdit(); moveSel(0, e.shiftKey ? -1 : 1); }
    else if (e.key === 'Escape') { e.preventDefault(); cancelEdit(); }
  });
  input.addEventListener('blur', () => finishEdit());
}

function finishEdit(skipRender) {
  if (!editing) return;
  const { r, c, input } = editing;
  editing = null;
  const doc = curDoc();
  const newVal = input.value;
  input.remove();
  if (doc) {
    // 中间新增行用 [] 即可（写端已开 flexible(true)，参差行能正常保存），
    // 避免为 10 万中间行各建满宽数组造成 O(n×width) 的时间/内存放大。
    // 只需保证「目标行自身」是连续、无 null 洞的字符串数组：
    // 稀疏洞会序列化成 null 让后端 Vec<String> 反序列化失败，必须显式用空串补。
    const rowCountBefore = doc.rows.length;
    const rowExistedBefore = r < doc.rows.length && Array.isArray(doc.rows[r]);
    const beforeSnap = rowExistedBefore ? doc.rows[r].slice() : null;
    while (doc.rows.length <= r) doc.rows.push([]);
    if (doc.rows.length > rowCountBefore) invalidateSortState(doc);
    const row = doc.rows[r];
    while (row.length <= c) row.push('');
    // 非字符串单元格（畸形快照/脏数据）统一转成字符串，杜绝 val.trim is not a function
    for (let i = 0; i < row.length; i++) if (typeof row[i] !== 'string') row[i] = row[i] == null ? '' : String(row[i]);
    const oldVal = row[c] || '';
    if (newVal !== oldVal) {
      const base = historyBase();
      row[c] = newVal;
      const beforeMap = new Map();
      if (beforeSnap !== null) beforeMap.set(r, beforeSnap);
      const afterMap = new Map([[r, row.slice()]]);
      const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length, beforeMap, afterMap);
      if (entry) pushHistory(entry);
      invalidateCols(doc);
      markDirty(true);
    }
  }
  if (!skipRender) renderGrid();
  updateSelStatus();
}

function cancelEdit() {
  if (!editing) return;
  const { input } = editing;
  editing = null;
  input.remove();
  renderGrid();
}

function moveSel(dr, dc) {
  const doc = curDoc();
  if (!doc) return;
  const nRows = viewRows(doc);
  sel.r = Math.max(0, Math.min(nRows - 1, sel.r + dr));
  const maxC = Math.max(viewCols(doc) - 1, 0);
  sel.c = Math.max(0, Math.min(maxC, sel.c + dc));
  selAnchor = { r: sel.r, c: sel.c };  // 键盘移动折叠为单选
  ensureVisible();
  updateSelStatus(); renderGrid();
}

// 清空当前选区内所有单元格
function clearSelection() {
  const doc = curDoc();
  if (!doc || doc.readonly) return;
  const b = selBounds();
  const base = historyBase();
  const rowCountBefore = doc.rows.length;
  const beforeMap = new Map();
  for (let r = b.r1; r <= b.r2; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    let has = false;
    const cEnd = Math.min(b.c2, row.length - 1);
    for (let c = b.c1; c <= cEnd; c++) { if (row[c]) { has = true; break; } }
    if (has) beforeMap.set(r, row.slice());
  }
  if (!beforeMap.size) return;
  for (const r of beforeMap.keys()) {
    const row = doc.rows[r];
    const cEnd = Math.min(b.c2, row.length - 1);
    for (let c = b.c1; c <= cEnd; c++) row[c] = '';
  }
  const afterMap = new Map();
  for (const r of beforeMap.keys()) afterMap.set(r, doc.rows[r].slice());
  const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length, beforeMap, afterMap);
  if (entry) pushHistory(entry);
  markDirty(true); renderGrid();
}

// ============ 复制 / 粘贴（TSV，可直接粘到 Excel / 微信） ============
// 选区序列化为制表符分隔文本；含制表符/换行/引号的值按 CSV 规则加引号转义
function cellToTsv(v) {
  const s = typeof v === 'string' ? v : (v == null ? '' : String(v));
  return /[\t\n\r"]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function selectionToTsv() {
  const doc = curDoc();
  if (!doc || !Array.isArray(doc.rows)) return '';
  const b = selBounds();
  const lines = [];
  for (let r = b.r1; r <= b.r2; r++) {
    const row = Array.isArray(doc.rows[r]) ? doc.rows[r] : [];
    const cells = [];
    for (let c = b.c1; c <= b.c2; c++) cells.push(cellToTsv(row[c]));
    lines.push(cells.join('\t'));
  }
  return lines.join('\n');
}
function copySelection() {
  if (editing) return;             // 编辑态交给输入框自身处理
  const txt = selectionToTsv();
  if (!txt) { toast('没有可复制的内容'); return; }
  copyText(txt);
  const b = selBounds();
  const n = (b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1);
  toast(`已复制 ${n} 个单元格，可直接粘贴到 Excel`);
}

// 通用复制文本：优先 navigator.clipboard，失败降级 execCommand
function copyText(txt) {
  let done = false;
  try {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).catch(() => fallbackCopy(txt));
      done = true;
    }
  } catch (e) {}
  if (!done) fallbackCopy(txt);
}
function fallbackCopy(txt) {
  try {
    const pad = getClipPad();
    pad.value = txt;
    pad.focus(); pad.select();
    document.execCommand('copy');
    pad.blur();
  } catch (e) {}
}

// 解析 TSV/CSV 文本为二维数组（支持引号包裹与转义）
function parseDelimited(text, delim) {
  const rows = [];
  let row = [], field = '', i = 0, quoted = false;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === '') { quoted = true; i++; continue; }
    if (ch === delim) { row.push(field); field = ''; i++; continue; }
    if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; i++; continue; }
    if (ch === '\r') { i++; continue; }
    field += ch; i++;
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}
// 把剪贴板文本粘贴到选区左上角起点；支持从 Excel 复制的多行多列
function pasteText(text) {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) { toast('当前表格不可编辑'); return; }
  if (!text || !text.trim()) return;
  // 选分隔符：优先 Tab（Excel），否则用当前文档分隔符
  const delim = text.indexOf('\t') >= 0 ? '\t' : (doc.delimiter === 'tab' ? '\t' : (doc.delimiter || ','));
  const grid = parseDelimited(text.replace(/\r/g, ''), delim);
  if (!grid.length) return;
  const base = historyBase();
  const rowCountBefore = doc.rows.length;
  const b = selBounds();
  const r0 = b.r1, c0 = b.c1;
  const rLast = r0 + grid.length - 1;
  const beforeMap = new Map();
  for (let r = r0; r <= rLast; r++) beforeMap.set(r, Array.isArray(doc.rows[r]) ? doc.rows[r].slice() : null);
  let changed = false;
  grid.forEach((grow, ri) => {
    const r = r0 + ri;
    while (doc.rows.length <= r) doc.rows.push([]);
    const row = doc.rows[r];
    grow.forEach((val, ci) => {
      const c = c0 + ci;
      while (row.length <= c) row.push('');
      row[c] = val;
      changed = true;
    });
    // 规范为纯字符串数组，杜绝稀疏洞/非字符串
    for (let k = 0; k < row.length; k++) if (typeof row[k] !== 'string') row[k] = row[k] == null ? '' : String(row[k]);
  });
  // 粘贴把行数往下扩展时，同样会破坏排序的“原始顺序”备份
  if (rLast >= rowCountBefore) invalidateSortState(doc);
  if (changed) {
    const afterMap = new Map();
    for (let r = r0; r <= rLast; r++) afterMap.set(r, Array.isArray(doc.rows[r]) ? doc.rows[r].slice() : null);
    const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length, beforeMap, afterMap);
    if (entry) pushHistory(entry);
    invalidateCols(doc);
    markDirty(true);
    // 选区折叠为粘贴区首格
    sel = { r: r0, c: c0 }; selAnchor = { r: r0, c: c0 };
    renderGrid(); updateSelStatus();
    toast(`已粘贴 ${grid.length} 行`);
  }
}
function pasteFromClipboard() {
  if (editing) return;
  // 优先从 paste 事件的 clipboardData（bindEvents 里处理）；此处用于 Ctrl+V 兜底读系统剪贴板
  if (navigator.clipboard && navigator.clipboard.readText) {
    navigator.clipboard.readText().then(pasteText).catch(() => toast('读取剪贴板失败，请用 Ctrl+V'));
  } else {
    toast('请按 Ctrl+V 粘贴');
  }
}

// ============ 查找（Ctrl+F） ============
function openFind(withReplace) {
  findState.open = true;
  $('findbar').classList.remove('hidden');
  const rep = $('replace-row');
  if (rep) rep.classList.toggle('hidden', !withReplace);
  const input = $('find-input');
  input.focus(); input.select();
}
function closeFind() {
  findState.open = false;
  findState.query = ''; findState.hits = []; findState.idx = -1;
  $('findbar').classList.add('hidden');
  renderGrid();  // 清掉高亮
}
// 重新收集当前文档所有命中位置（不区分大小写）
function collectHits(q) {
  const doc = curDoc();
  findState.query = q;
  findState.hits = []; findState.idx = -1;
  if (!q || !doc || !Array.isArray(doc.rows)) { updateFindCount(); return; }
  const ql = q.toLowerCase();
  const rows = doc.rows.length;
  const cols = isBlankDoc(doc) ? viewCols(doc) : viewCols(doc);
  for (let r = 0; r < rows; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < cols; c++) {
      const raw = row[c];
      const v = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
      if (v.toLowerCase().indexOf(ql) >= 0) findState.hits.push({ r, c });
    }
  }
  updateFindCount();
}
function updateFindCount() {
  const el = $('find-count');
  if (!el) return;
  el.textContent = findState.hits.length ? `${findState.idx + 1} / ${findState.hits.length}` : (findState.query ? '0 / 0' : '0 / 0');
}
// 跳到第 idx 个命中
function gotoHit(idx) {
  if (!findState.hits.length) return;
  findState.idx = ((idx % findState.hits.length) + findState.hits.length) % findState.hits.length;
  const hit = findState.hits[findState.idx];
  sel = { r: hit.r, c: hit.c }; selAnchor = { r: hit.r, c: hit.c };
  ensureVisible();
  renderGrid(); updateSelStatus();
  updateFindCount();
}
// dir: 1 下一个 / -1 上一个；从当前焦点位置往后/往前找
function findNext(dir = 1) {
  const q = $('find-input').value;
  if (q !== findState.query) collectHits(q);
  if (!findState.hits.length) { updateFindCount(); if (q) toast('没有匹配内容'); return; }
  // 找第一个行号*big+列号 大于/小于当前焦点的命中
  const cur = sel.r * 100000 + sel.c;
  let target = -1;
  if (dir > 0) {
    for (let i = 0; i < findState.hits.length; i++) {
      const h = findState.hits[i];
      if (h.r * 100000 + h.c > cur) { target = i; break; }
    }
    if (target < 0) target = 0;   // 从头循环
  } else {
    for (let i = findState.hits.length - 1; i >= 0; i--) {
      const h = findState.hits[i];
      if (h.r * 100000 + h.c < cur) { target = i; break; }
    }
    if (target < 0) target = findState.hits.length - 1;
  }
  gotoHit(target);
}

// ============ 按列排序（点表头） ============
// 三态循环：升序 → 降序 → 还原原始顺序
// 行结构变化（插入/删除行、向下粘贴/编辑扩展行）后，排序的“原始顺序”备份 _sortBackup
// 已与当前行集合不一致，继续保留会让「还原原始顺序」丢掉新增行或复活已删行。统一清空排序状态。
function invalidateSortState(doc) {
  if (!doc) return;
  doc._sort = { col: -1, dir: 0 };
  doc._sortBackup = null;
}
function sortByCol(c) {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const beforeBackup = doc._sortBackup || null;
  // 首次排序前备份原始行顺序（浅拷贝：只保存行对象引用，不复制单元格）
  let beforeRows;
  if (!doc._sortBackup) {
    doc._sortBackup = doc.rows.slice();
    beforeRows = doc._sortBackup;
  } else {
    beforeRows = doc.rows.slice();
  }
  const prevSort = doc._sort ? { ...doc._sort } : null;
  const st = doc._sort ? { ...doc._sort } : { col: -1, dir: 0 };
  if (st.col !== c) { st.col = c; st.dir = 1; }
  else if (st.dir === 1) { st.dir = -1; }
  else {
    // 第三次：还原
    const base = historyBase();
    doc.rows = doc._sortBackup.slice();
    doc._sort = { col: -1, dir: 0 };
    pushHistory({
      type: 'order', beforeRows, afterRows: doc.rows.slice(),
      beforeSort: prevSort, afterSort: { ...doc._sort }, beforeBackup, afterBackup: doc._sortBackup || null, ...base,
    });
    doc._colOffsets = null; invalidateCols(doc);
    markDirty(true); renderGrid();
    toast('已还原原始顺序');
    return;
  }
  const base = historyBase();
  doc._sort = st;
  const dir = st.dir;
  const numRe = /^-?\d+(\.\d+)?$/;
  doc.rows.sort((a, b) => {
    const av = a && a[c] != null ? String(a[c]).trim() : '';
    const bv = b && b[c] != null ? String(b[c]).trim() : '';
    const an = numRe.test(av.replace(/,/g, '')), bn = numRe.test(bv.replace(/,/g, ''));
    // 数字行始终排在文本行前（分组优先级不随升降序翻转），只有组内大小才乘 dir
    if (an !== bn) return an ? -1 : 1;
    let cmp;
    if (an && bn) cmp = parseFloat(av.replace(/,/g, '')) - parseFloat(bv.replace(/,/g, ''));
    else cmp = av.localeCompare(bv, 'zh-CN', { numeric: true });
    return cmp * dir;
  });
  pushHistory({
    type: 'order', beforeRows, afterRows: doc.rows.slice(),
    beforeSort: prevSort, afterSort: { ...st }, beforeBackup, afterBackup: doc._sortBackup || null, ...base,
  });
  doc._colOffsets = null; invalidateCols(doc);
  markDirty(true);
  renderGrid();
  toast(`按 ${colName(c)} ${dir > 0 ? '升序' : '降序'}`);
}

// ============ 全选（Ctrl+A） ============
function selectAll() {
  const doc = curDoc();
  if (!doc) return;
  selAnchor = { r: 0, c: 0 };
  sel = { r: Math.max(0, viewRows(doc) - 1), c: Math.max(0, viewCols(doc) - 1) };
  renderGrid(); updateSelStatus();
  toast('已全选');
}

// ============ 查找替换 ============
// 把某单元格里所有匹配（不区分大小写）替换为新串，返回是否改动
function replaceInCell(raw, q, repl) {
  const s = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
  if (!q) return { val: s, n: 0 };
  const ql = s.toLowerCase(), target = q.toLowerCase();
  let out = '', from = 0, n = 0, at;
  while ((at = ql.indexOf(target, from)) >= 0) {
    out += s.slice(from, at) + repl;
    from = at + target.length; n++;
    if (target.length === 0) break;
  }
  if (!n) return { val: s, n: 0 };
  out += s.slice(from);
  return { val: out, n };
}
function replaceOne() {
  const doc = curDoc();
  const q = $('find-input').value;
  const repl = $('replace-input').value;
  if (!doc || doc.readonly) { toast('当前表格不可编辑'); return; }
  if (!q) { toast('请先输入查找内容'); return; }
  if (findState.query !== q) collectHits(q);
  const at = findState.idx >= 0 ? findState.idx : 0;
  const h = findState.hits[at];
  if (!h) { toast('没有匹配内容'); return; }
  findState.idx = at;
  const { r, c } = h;
  const row = doc.rows[r];
  if (!Array.isArray(row)) return;
  const res = replaceInCell(row[c], q, repl);
  if (!res.n) { toast('没有匹配内容'); return; }
  const base = historyBase();
  const rowCountBefore = doc.rows.length;
  const beforeSnap = row.slice();
  row[c] = res.val;
  const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length,
    new Map([[r, beforeSnap]]), new Map([[r, row.slice()]]));
  if (entry) pushHistory(entry);
  invalidateCols(doc); markDirty(true);
  collectHits(q);            // 刷新命中（该格若已不含 q 会自动移出）
  if (findState.hits.length) gotoHit(Math.min(at, findState.hits.length - 1));
  else renderGrid();
  updateSelStatus();
  toast('已替换 1 处');
}
function replaceAll() {
  const doc = curDoc();
  const q = $('find-input').value;
  const repl = $('replace-input').value;
  if (!doc || doc.readonly) { toast('当前表格不可编辑'); return; }
  if (!q) { toast('请先输入查找内容'); return; }
  let count = 0;
  const changedRows = new Set();
  // 先试算，避免没有匹配时白压历史
  for (let r = 0; r < doc.rows.length; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const n = replaceInCell(row[c], q, repl).n;
      if (n) { count += n; changedRows.add(r); }
    }
  }
  if (!count) { toast('没有匹配内容'); return; }
  const base = historyBase();
  const rowCountBefore = doc.rows.length;
  const beforeMap = new Map();
  for (const r of changedRows) beforeMap.set(r, doc.rows[r].slice());
  for (let r = 0; r < doc.rows.length; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = 0; c < row.length; c++) {
      const res = replaceInCell(row[c], q, repl);
      if (res.n) row[c] = res.val;
    }
  }
  const afterMap = new Map();
  for (const r of changedRows) afterMap.set(r, doc.rows[r].slice());
  const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length, beforeMap, afterMap);
  if (entry) pushHistory(entry);
  invalidateCols(doc); markDirty(true);
  collectHits(q); renderGrid(); updateSelStatus();
  toast(`已替换 ${count} 处`);
}

// ============ 插入 / 删除 行、列 ============
function ensureRowLen(row, n) {
  while (row.length < n) row.push('');
  for (let i = 0; i < row.length; i++) if (typeof row[i] !== 'string') row[i] = row[i] == null ? '' : String(row[i]);
}
function insertRow(above) {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const b = selBounds();
  const at = above ? b.r1 : b.r2 + 1;
  const base = historyBase();
  const width = Math.max(viewCols(doc), 1);
  const row = new Array(width).fill('');
  doc.rows.splice(at, 0, row);
  invalidateSortState(doc);
  pushHistory({ type: 'rowInsert', at, row, ...base });
  invalidateCols(doc); markDirty(true);
  sel = { r: at, c: sel.c }; selAnchor = { ...sel };
  renderGrid(); updateSelStatus();
  toast(above ? '已在上方插入行' : '已在下方插入行');
}
function insertCol(left) {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const b = selBounds();
  const at = left ? b.c1 : b.c2 + 1;
  const base = historyBase();
  const oldLens = doc.rows.map(r => Array.isArray(r) ? r.length : -1);
  const widthsBefore = Array.isArray(doc._colWidths) ? doc._colWidths.slice() : null;
  for (const row of doc.rows) {
    if (!Array.isArray(row)) continue;
    row.splice(at, 0, '');
  }
  // 列宽数组同步插一格
  ensureWidths(doc, viewCols(doc));
  if (Array.isArray(doc._colWidths)) doc._colWidths.splice(at, 0, COL_W);
  const widthsAfter = Array.isArray(doc._colWidths) ? doc._colWidths.slice() : null;
  pushHistory({ type: 'colInsert', at, oldLens, widthsBefore, widthsAfter, ...base });
  doc._colOffsets = null; invalidateCols(doc); markDirty(true);
  sel = { r: sel.r, c: at }; selAnchor = { ...sel };
  renderGrid(); updateSelStatus();
  toast(left ? '已在左侧插入列' : '已在右侧插入列');
}
function deleteRows() {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const b = selBounds();
  const base = historyBase();
  const removed = doc.rows.slice(b.r1, b.r2 + 1);
  doc.rows.splice(b.r1, b.r2 - b.r1 + 1);
  const pushedEmpty = !doc.rows.length;
  if (pushedEmpty) doc.rows.push([]);
  invalidateSortState(doc);
  pushHistory({ type: 'rowDelete', at: b.r1, removed, pushedEmpty, ...base });
  invalidateCols(doc); markDirty(true);
  sel = { r: Math.min(b.r1, doc.rows.length - 1), c: sel.c }; selAnchor = { ...sel };
  renderGrid(); updateSelStatus();
  toast('已删除选中行');
}
function deleteCols() {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const b = selBounds();
  const n = b.c2 - b.c1 + 1;
  const base = historyBase();
  const oldLens = doc.rows.map(r => Array.isArray(r) ? r.length : -1);
  const removedCols = [];
  for (let c = b.c1; c < b.c1 + n; c++) {
    const col = new Array(doc.rows.length);
    for (let r = 0; r < doc.rows.length; r++) {
      const row = doc.rows[r];
      col[r] = Array.isArray(row) && c < row.length ? row[c] : undefined;
    }
    removedCols.push(col);
  }
  const widthsBefore = Array.isArray(doc._colWidths) ? doc._colWidths.slice() : null;
  for (const row of doc.rows) {
    if (!Array.isArray(row)) continue;
    row.splice(b.c1, n);
    ensureRowLen(row, 1);
  }
  if (Array.isArray(doc._colWidths)) doc._colWidths.splice(b.c1, n);
  const widthsAfter = Array.isArray(doc._colWidths) ? doc._colWidths.slice() : null;
  pushHistory({ type: 'colDelete', at: b.c1, n, oldLens, removedCols, widthsBefore, widthsAfter, ...base });
  doc._colOffsets = null; invalidateCols(doc); markDirty(true);
  sel = { r: sel.r, c: Math.min(b.c1, Math.max(0, viewCols(doc) - 1)) }; selAnchor = { ...sel };
  renderGrid(); updateSelStatus();
  toast('已删除选中列');
}

// ============ 格式转换 ============
function transformSelection(kind) {
  const doc = curDoc();
  if (!doc || doc.readonly || !Array.isArray(doc.rows)) return;
  const b = selBounds();
  const numRe = /^-?\d+(\.\d+)?$/;
  const apply = (v) => {
    switch (kind) {
      case 'upper': return v.toUpperCase();
      case 'lower': return v.toLowerCase();
      case 'trim': return v.trim();
      case 'thousands': {
        const t = v.replace(/,/g, '');
        if (!numRe.test(t)) return v;                 // 非纯数字不动
        const neg = t.startsWith('-');
        const abs = t.replace(/^-/, '');             // 去掉负号，避免前导零干扰分组
        // 用 Number 规整（去掉 0012345 这类前导零），再拆整数/小数部分
        const parts = String(Number(abs)).split('.');
        let ip = parts[0].replace(/\B(?=(\d{3})+(?!\d))/g, ',');
        return (neg ? '-' : '') + ip + (parts.length > 1 ? '.' + parts[1] : '');
      }
      default: return v;
    }
  };
  // 先试算有无变化，确定会改再记历史（历史记录必须是"改动前"的状态）
  let willChange = false;
  for (let r = b.r1; r <= b.r2 && !willChange; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = b.c1; c <= b.c2; c++) {
      const raw = row[c];
      const v = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
      if (apply(v) !== v) { willChange = true; break; }
    }
  }
  if (!willChange) { toast('选中区域无需转换'); return; }
  const base = historyBase();
  const rowCountBefore = doc.rows.length;
  const beforeMap = new Map();
  for (let r = b.r1; r <= b.r2 && r < doc.rows.length; r++) {
    if (Array.isArray(doc.rows[r])) beforeMap.set(r, doc.rows[r].slice());
  }
  for (let r = b.r1; r <= b.r2; r++) {
    const row = doc.rows[r];
    if (!Array.isArray(row)) continue;
    for (let c = b.c1; c <= b.c2; c++) {
      const raw = row[c];
      const v = typeof raw === 'string' ? raw : (raw == null ? '' : String(raw));
      row[c] = apply(v);
    }
  }
  const afterMap = new Map();
  for (const r of beforeMap.keys()) afterMap.set(r, doc.rows[r].slice());
  const entry = makeRowsEntry(base, rowCountBefore, doc.rows.length, beforeMap, afterMap);
  if (entry) pushHistory(entry);
  invalidateCols(doc); markDirty(true); renderGrid(); updateSelStatus();
  toast('格式已转换');
}

// ============ 右键菜单 ============
// 打开单元格右键菜单：先将菜单移到视口内安全位置，空间不足时自动向左/向上翻转
function openCtxMenu(x, y) {
  const menu = $('ctx-menu');
  if (!menu) return;
  const doc = curDoc();
  const ro = !doc || doc.readonly;
  menu.querySelectorAll('[data-ro]').forEach(el => el.classList.toggle('disabled', ro));

  // 先以 0,0 显示再量真实尺寸；hidden 状态量不到宽高，不能直接按原始坐标定位
  menu.style.left = '0px';
  menu.style.top = '0px';
  menu.classList.remove('hidden');
  const rect = menu.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const margin = 8;
  const anchorX = Number.isFinite(x) ? x : 0;
  const anchorY = Number.isFinite(y) ? y : 0;

  let left = anchorX;
  let top = anchorY;
  if (vw > 0 && left + rect.width + margin > vw) {
    // 右侧空间不足：优先翻到光标左侧展开；左侧也放不下再贴视口右缘
    const leftOfCursor = anchorX - rect.width;
    left = leftOfCursor >= margin ? leftOfCursor : Math.max(margin, vw - rect.width - margin);
  }
  if (vh > 0 && top + rect.height + margin > vh) {
    // 下方空间不足：先尝试翻到光标上方，上方也不够再贴视口底部
    const above = anchorY - rect.height - margin;
    top = above >= margin ? above : Math.max(margin, vh - rect.height - margin);
  }
  if (vw > 0) left = Math.min(Math.max(margin, left), Math.max(margin, vw - rect.width - margin));
  if (vh > 0) top = Math.min(Math.max(margin, top), Math.max(margin, vh - rect.height - margin));
  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  ctxMenuOpen = true;
}

function closeCtxMenu() {
  const menu = $('ctx-menu');
  if (menu) menu.classList.add('hidden');
  ctxMenuOpen = false;
}
let ctxMenuOpen = false;

function ensureVisible() {
  const host = $('grid-scroll');
  const top = HEAD_H + sel.r * ROW_H;
  const bottom = top + ROW_H;
  if (top < host.scrollTop + HEAD_H) host.scrollTop = Math.max(0, top - HEAD_H);
  else if (bottom > host.scrollTop + host.clientHeight) host.scrollTop = bottom - host.clientHeight + 4;
  const left = ROWHEAD_W + colLeft(sel.c);
  const right = left + colW(sel.c);
  if (left < host.scrollLeft + ROWHEAD_W) host.scrollLeft = Math.max(0, left - ROWHEAD_W);
  else if (right > host.scrollLeft + host.clientWidth) host.scrollLeft = right - host.clientWidth + 4;
}

function markDirty(v) {
  const t = curTab();
  if (!t) return;
  t.dirty = v;
  if (!v) { t._snapSkipped = false; t._snapWarned = false; }
  // 数据变了，查找命中位置可能失效，清掉高亮（查找栏仍开着，用户可重新搜）
  if (v && findState.hits.length) { findState.hits = []; findState.idx = -1; updateFindCount(); }
  renderTabs();
  // 接通崩溃快照：原 scheduleSnapshot 只有定义从未调用，导致断电/崩溃无任何可恢复数据。
  // 借鉴简记（快照真的在跑）的防护：每次标记脏后安排 30s 防抖快照。
  if (v) scheduleSnapshot();
}

// ============ 文件操作 ============
async function openFile() {
  try {
    const doc = await invoke('open_table_file', {});
    if (!doc) return;
    addRecent(doc.path);
    const tab = makeTab(doc);
    tabs.push(tab);
    switchTab(tabs.length - 1);
    renderSheetBar();
    const srcLabel = doc.source === 'csv' ? 'CSV' : doc.source.toUpperCase();
    toast(`已打开 ${srcLabel}：${doc.rows.length} 行`);
  } catch (e) {
    if (!String(e).includes('未选择')) toast('打开失败：' + e, 3000);
  }
}

async function openFromPath(path) {
  try {
    const ext = String(path).split('.').pop().toLowerCase();
    const isExcel = ['xlsx','xlsm','xls','xlsb','ods'].includes(ext);
    let doc;
    if (isExcel) {
      // Excel：空 sheet 名 = 读第一个工作表（后端自动取首表）
      doc = await invoke('read_excel_sheet', { path, sheet: '' });
    } else {
      // CSV：read_csv_path 内部在 delim 省略时自行轻量探测（见 main.rs），一次搞定不重复 IO
      doc = await invoke('read_csv_path', { path, delim: null });
    }
    if (!doc) return;
    tabs.push(makeTab(doc));
    switchTab(tabs.length - 1);
    renderSheetBar();
    addRecent(path);
    const srcLabel = doc.source === 'csv' ? 'CSV' : String(doc.source || 'Excel').toUpperCase();
    toast(`已打开 ${srcLabel}：${doc.rows.length} 行${doc.readonly ? '（只读）' : ''}`);
  } catch (e) { toast('打开失败：' + e, 3000); }
}

async function switchSheet(name) {
  const doc = curDoc();
  if (!doc || doc.readonly === false && doc.source === 'csv') return;
  try {
    finishEdit();
    const fresh = await invoke('read_excel_sheet', { path: doc.path, sheet: name });
    curTab().doc = fresh;
    sel = { r: 0, c: 0 }; selAnchor = { r: 0, c: 0 }; resetDrag();
    renderSheetBar(); renderGrid(); refreshStatus(); updateSelStatus();
  } catch (e) { toast('切换工作表失败：' + e, 3000); }
}

function renderSheetBar() {
  const bar = $('sheetbar');
  const doc = curDoc();
  if (!doc || doc.source === 'csv' || !doc.sheets || doc.sheets.length <= 1) {
    bar.classList.add('hidden'); bar.innerHTML = ''; return;
  }
  bar.classList.remove('hidden'); bar.innerHTML = '';
  doc.sheets.forEach(name => {
    const el = document.createElement('div');
    el.className = 'sheet-tab' + (name === doc.sheet ? ' active' : '');
    el.textContent = name;
    el.addEventListener('click', () => switchSheet(name));
    bar.appendChild(el);
  });
}

// 解析保存编码：auto 模式沿用文档原编码与原 BOM 状态（避免打开 GBK 什么都没改、Ctrl+S 后文件被静默转 UTF-8）；
// 无来源编码的新文件回落到 UTF-8，BOM 跟随“导出带 BOM”设置。
function saveEnc(doc) {
  if (cfg.csvEncoding === 'auto') {
    const enc = doc && doc.encoding && doc.encoding !== 'auto' ? doc.encoding : 'utf-8';
    const isNew = !doc || !doc.encoding || doc.encoding === 'auto';
    const bom = enc === 'utf-8-bom' ? true : (isNew && enc === 'utf-8' ? cfg.csvBom : false);
    return { encoding: enc, bom };
  }
  // 显式编码：utf-8-bom 恒带 BOM；gbk 恒不带；utf-8 看复选框
  const bom = cfg.csvEncoding === 'utf-8-bom' ? true : (cfg.csvEncoding === 'gbk' ? false : cfg.csvBom);
  return { encoding: cfg.csvEncoding, bom };
}

async function doSave() {
  // 编辑框未失焦时 Ctrl+S：invoke 会立即序列化文档，此时最后编辑还在 input 里没写回模型，
  // 导致保存的是旧值（实测竞态）。先强制提交编辑再保存。
  finishEdit();
  const t = curTab(); const doc = t && t.doc;
  if (!doc) { toast('没有可保存的表格'); return; }
  if (doc.readonly) { toast('该表格为只读，无法保存'); return; }
  // 新建/未命名表格：首次保存需选择位置（唯一弹窗，不提供独立「另存为」入口）
  if (!doc.path) {
    try {
      const se = saveEnc(doc);
      const saved = await invoke('save_csv_as', {
        doc, encoding: se.encoding, bom: se.bom, delim: doc.delimiter,
        defaultName: (t.name || '未命名') + '.csv',
      });
      t.doc = saved;
      t.name = saved.path.split(/[\\/]/).pop();
      t.untitledNo = 0;
      markDirty(false);
      addRecent(saved.path);
      renderTabs(); refreshStatus(); refreshTitle();
      await writeSnapshotNow();
      toast('已保存：' + saved.path);
    } catch (e) { if (!String(e).includes('未选择')) toast('保存失败：' + e, 3500); }
    return;
  }
  try {
    const se = saveEnc(doc);
    const saved = await invoke('save_csv', {
      path: doc.path, doc, encoding: se.encoding, bom: se.bom, delim: doc.delimiter,
    });
    t.doc = saved;
    markDirty(false);
    addRecent(saved.path);
    refreshStatus();
    await writeSnapshotNow();
    toast('已保存：' + saved.path);
  } catch (e) { toast('保存失败：' + e, 3500); }
}

async function doExportExcel() {
  const t = curTab(); const doc = t && t.doc;
  if (!doc || !doc.rows || doc.rows.length === 0) { toast('没有可导出的表格'); return; }
  try {
    const path = await invoke('export_xlsx', { doc });
    toast('已导出 Excel：' + path, 3000);
  } catch (e) { if (!String(e).includes('未选择')) toast('导出失败：' + e, 3500); }
}

function addRecent(path) {
  if (!path) return;
  cfg.recentFiles = [path, ...cfg.recentFiles.filter(p => p !== path)].slice(0, clampInt(cfg.recentLimit, 10, 0, 50));
  saveConfig({ silent: true });
}
function clampInt(v, def, min, max) {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def;
}

function refreshStatus() {
  updateSnapWarn();
  const doc = curDoc();
  if (!doc) {
    $('sb-encoding').textContent = '—'; $('sb-delim').textContent = '—';
    $('sb-source').textContent = '—'; $('sb-rows').textContent = '共 0 行';
    $('sb-cols').textContent = '0 列'; $('sb-size').textContent = '0 B';
    return;
  }
  const maxC = viewCols(doc);
  $('sb-encoding').textContent = doc.source === 'csv' ? (doc.encoding || 'utf-8').toUpperCase() : '—';
  const d = doc.delimiter === 'tab' ? 'Tab' : doc.delimiter;
  $('sb-delim').textContent = '分隔符 ' + (d || '—');
  $('sb-source').textContent = doc.source === 'csv' ? 'CSV' : (doc.source || '').toUpperCase();
  $('sb-rows').textContent = '共 ' + viewRows(doc).toLocaleString() + ' 行';
  $('sb-cols').textContent = maxC + ' 列';
  $('sb-size').textContent = fmtSize(doc.size);
  updateSelStatus();
}

async function refreshTitle() {
  const name = tabName(curTab() || {});
  try { await invoke('set_title', { title: name + ' - 简表' }); } catch (e) {}
}

// ============ 配置 ============
async function loadConfig() {
  try {
    const c = await invoke('read_config');
    cfg.theme = c.theme || 'follow';
    // 旧版本被移除的主题（天蓝/深蓝/灰阶/樱花）回落到跟随系统
    if (cfg.theme !== 'follow' && !THEME_NAMES[cfg.theme]) cfg.theme = 'follow';
    // 以 theme 为唯一事实源：旧配置里的 followSystem 可能是旧版残留值，这里重新推导，避免首屏缓存判断错主题
    cfg.followSystem = cfg.theme === 'follow';
    cfg.fontFamily = c.fontFamily || 'Microsoft YaHei';
    cfg.fontSize = clampInt(c.fontSize, 13, 9, 28);
    cfg.csvEncoding = ['auto','utf-8','utf-8-bom','gbk'].includes(c.csvEncoding) ? c.csvEncoding : 'auto';
    cfg.csvDelim = [',',';','tab','|'].includes(c.csvDelimiter) ? c.csvDelimiter : ',';
    cfg.csvBom = c.csvBom !== false;
    cfg.recentLimit = clampInt(c.recentLimit, 10, 0, 50);
    cfg.recentFiles = Array.isArray(c.recentFiles) ? c.recentFiles.filter(x => typeof x === 'string') : [];
  } catch (e) {}
}
async function saveConfig(opts) {
  try {
    await invoke('write_config', { config: {
      theme: cfg.theme, followSystem: cfg.followSystem, fontFamily: cfg.fontFamily, fontSize: cfg.fontSize,
      csvEncoding: cfg.csvEncoding, csvDelimiter: cfg.csvDelim, csvBom: cfg.csvBom,
      recentLimit: cfg.recentLimit, recentFiles: cfg.recentFiles,
    }});
    return true;
  } catch (e) {
    // 以前这里静默吞错，磁盘只读/权限不足时仍提示“设置已保存”，实际重启就丢。
    if (!(opts && opts.silent)) toast('保存设置失败：' + e, 3500);
    return false;
  }
}

// ============ 设置面板 ============
async function openSettings() {
  $('settings-panel').classList.remove('hidden');
  $('set-encoding').value = cfg.csvEncoding;
  $('set-delim').value = cfg.csvDelim;
  $('set-bom').checked = cfg.csvBom;
  // 主题窗口预览卡片：即时预览只改 documentElement.dataset.theme 与状态栏文字，
  // 不写 cfg、不写 paint 缓存。取消/×/Esc 关闭时把界面恢复成进入时的主题即可。
  const themeHidden = $('set-theme');
  themeHidden.value = cfg.theme;
  const cardsBox = $('theme-cards');
  cardsBox.innerHTML = THEME_PREVIEW_ORDER.map(themeCardHtml).join('');
  const themeCards = [...cardsBox.querySelectorAll('.theme-card')];
  const resolvedTheme = (v) => v === 'follow'
    ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'black' : 'white')
    : v;
  const effectiveOnOpen = resolvedTheme(cfg.theme);
  const markThemeCard = (v) => themeCards.forEach(b => {
    const on = b.dataset.v === v;
    b.classList.toggle('sel', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
  const paintPreview = (v) => {
    const t = resolvedTheme(v);
    document.documentElement.dataset.theme = t;
    $('sb-theme').textContent = v === 'follow' ? '跟随系统' : (THEME_NAMES[t] || t);
    themeHidden.value = v;
    markThemeCard(v);
  };
  themeCards.forEach(b => { b.onclick = () => paintPreview(b.dataset.v); });
  markThemeCard(cfg.theme);
  // 字体即时预览：进入时记录原字体，选择时临时套到网格上，
  // 取消/×/Esc 关闭时回滚（只动 DOM，cfg 从未被预览改写）。
  const fontOrig = cfg.fontFamily;
  const previewFont = (f) => {
    const content = $('grid-content');
    if (content) content.style.fontFamily = `"${f}", "Microsoft YaHei", sans-serif`;
  };
  // 挂到面板上，关闭时统一回滚（只动 DOM，cfg 从未被预览改写）
  const panel = $('settings-panel');
  panel._restoreTheme = () => {
    document.documentElement.dataset.theme = effectiveOnOpen;
    $('sb-theme').textContent = cfg.theme === 'follow' ? '跟随系统' : (THEME_NAMES[cfg.theme] || cfg.theme);
    markThemeCard(cfg.theme);
    previewFont(fontOrig); // 回滚字体预览
  };
  $('set-size').value = cfg.fontSize;
  $('set-recent').value = cfg.recentLimit;
  // 字体列表：前端二次中文过滤 + 当前字体置顶（与简记一致），选择时即时预览
  try {
    if (!fontsCache) fontsCache = await invoke('list_system_fonts');
    let fonts = Array.isArray(fontsCache) ? fontsCache.filter(isCjkFont) : [];
    if (!fonts.length) fonts = fontsCache || []; // 过滤后为空则退回全部，避免下拉空白
    // 配置里的字体不在系统过滤列表时也要保留为第一项，否则下拉会落到别的字体，点保存就被悄悄改掉
    const ordered = [fontOrig, ...fonts.filter(f => f !== fontOrig)];
    const selFont = $('set-font');
    selFont.innerHTML = '';
    ordered.forEach(f => {
      const o = document.createElement('option'); o.value = f; o.textContent = f;
      selFont.appendChild(o);
    });
    selFont.value = fontOrig || fonts[0] || '';
    selFont.onchange = () => previewFont(selFont.value);
  } catch (e) {}
  renderRecentList();
  // 占用预览
  try {
    const u = await invoke('data_usage');
    $('usage-preview').textContent = `缓存占用：${u.files} 个文件，${fmtSize(u.bytes)}（快照 ${u.snapshots} 份，临时 ${u.temps} 个）`;
  } catch (e) { $('usage-preview').textContent = '占用统计暂不可用'; }
}

function renderRecentList() {
  const box = $('recent-list');
  if (!cfg.recentFiles.length) { box.innerHTML = '<div class="recent-empty">暂无最近文件</div>'; return; }
  box.innerHTML = '';
  cfg.recentFiles.forEach(p => {
    const el = document.createElement('div');
    el.className = 'recent-item'; el.textContent = p; el.title = p;
    el.addEventListener('click', () => openFromPath(p));
    box.appendChild(el);
  });
}

async function saveSettings() {
  const prev = { ...cfg, recentFiles: cfg.recentFiles.slice() };
  cfg.csvEncoding = $('set-encoding').value;
  cfg.csvDelim = $('set-delim').value;
  cfg.csvBom = $('set-bom').checked;
  cfg.theme = $('set-theme').value;
  cfg.followSystem = cfg.theme === 'follow';
  cfg.fontFamily = $('set-font').value || cfg.fontFamily;
  cfg.fontSize = clampInt($('set-size').value, 13, 9, 28);
  cfg.recentLimit = clampInt($('set-recent').value, 10, 0, 50);
  cfg.recentFiles = cfg.recentFiles.slice(0, cfg.recentLimit);
  const ok = await saveConfig();
  if (!ok) {
    // 写入失败：恢复内存配置与界面，保留设置弹窗让用户重试，不能假报成功
    Object.assign(cfg, prev);
    applyTheme(); applyGridFont(); renderGrid();
    return;
  }
  applyTheme(); applyGridFont(); renderGrid();
  $('settings-panel').classList.add('hidden');
  toast('设置已保存');
}

// ============ 快照（崩溃恢复） ============
// 大表防护：崩溃快照需要把整张表 JSON.stringify 成一大块字符串，实测 30 万行×12 列要 3.3 秒、125 MB。
// 超过预算的大表跳过自动快照（不卡界面、不占磁盘），由状态栏提示手动保存；小表仍保留崩溃恢复。
// 估算按字符长度的 2 倍计（给中文等多字节字符留余量），阈值 3 MB 约对应实际快照 5 MB 左右。
const SNAPSHOT_MAX_BYTES = 3 * 1024 * 1024;
const SNAPSHOT_MAX_CELLS = 400000;
function snapshotSizeOverBudget(doc) {
  const rows = doc && Array.isArray(doc.rows) ? doc.rows : [];
  if (rows.length > SNAPSHOT_MAX_CELLS) return true;
  let cells = 0, bytes = 160;
  for (let r = 0; r < rows.length; r++) {
    const row = rows[r];
    if (!Array.isArray(row)) continue;
    cells += row.length;
    if (cells > SNAPSHOT_MAX_CELLS) return true;
    let rowBytes = 4; // 方括号与逗号
    for (let c = 0; c < row.length; c++) {
      const v = row[c];
      rowBytes += 3 + (typeof v === 'string' ? v.length * 2 : (v == null ? 0 : String(v).length * 2));
    }
    bytes += rowBytes;
    if (bytes > SNAPSHOT_MAX_BYTES) return true;
  }
  return false;
}
let snapTimer = null;
function scheduleSnapshot() {
  if (snapTimer) clearTimeout(snapTimer);
  snapTimer = setTimeout(writeSnapshotNow, 30000);
}
function updateSnapWarn() {
  const el = $('sb-snap');
  if (!el) return;
  const t = curTab();
  el.classList.toggle('hidden', !(t && t.dirty && t._snapSkipped));
}
async function writeSnapshotNow() {
  const dirtyTabs = tabs.filter(t => t.doc && t.dirty);
  const docs = [];
  let skipped = 0;
  for (const t of dirtyTabs) {
    if (snapshotSizeOverBudget(t.doc)) {
      skipped++;
      t._snapSkipped = true;
      if (!t._snapWarned) {
        t._snapWarned = true;
        toast('表格较大，已跳过自动崩溃备份，请记得手动保存（Ctrl+S）', 4200);
      }
      continue;
    }
    try {
      // 只序列化持久字段，避免把 _sort/_colWidths/_colOffsets 等运行时状态带进快照，
      // 否则恢复后会残留过期排序/列宽状态。
      const content = JSON.stringify({
        path: t.doc.path, rows: t.doc.rows, delimiter: t.doc.delimiter, encoding: t.doc.encoding,
        size: t.doc.size, readonly: t.doc.readonly, sheet: t.doc.sheet, sheets: t.doc.sheets, source: t.doc.source,
      });
      t._snapSkipped = false;
      docs.push({ path: t.doc.path, source: t.doc.source, sheet: t.doc.sheet, content, readonly: t.doc.readonly });
    } catch (e) {
      skipped++;
      t._snapSkipped = true;
    }
  }
  for (const t of tabs) {
    if (!t) continue;
    if (!t.doc || !t.dirty) { t._snapSkipped = false; t._snapWarned = false; }
  }
  updateSnapWarn();
  try {
    if (docs.length) await invoke('write_snapshot', { docs });
    // 没有可写入的未保存内容（包括大表跳过）就清掉旧快照，避免旧版本被误恢复
    else await invoke('clear_snapshots');
  } catch (e) {}
}
async function clearSnapshots() {
  try { await invoke('clear_snapshots'); } catch (e) {}
}
async function tryRestoreSnapshot() {
  try {
    const snap = await invoke('read_latest_snapshot');
    if (!snap || !snap.docs || !snap.docs.length) return false;
    if (!confirm('检测到上次异常退出，是否恢复未保存的表格？')) {
      await clearSnapshots();   // 用户明确不恢复：清掉旧快照，别每次启动都追问
      return false;
    }
    let restored = 0;
    for (const d of snap.docs) {
      try {
        const doc = JSON.parse(d.content);
        // 畸形快照校验：逐行确认是字符串数组，否则后续 renderGrid 的 val.trim() 会抛错，
        // 让整个应用进入「僵尸页签」坏状态。不合格单元格归一为空串。
        if (!doc || !Array.isArray(doc.rows)) continue;
        doc.rows = doc.rows.map(row => Array.isArray(row)
          ? row.map(c => typeof c === 'string' ? c : (c == null ? '' : String(c)))
          : ['']);
        const tab = makeTab(doc);
        tab.dirty = true;  // 恢复的内容尚未落盘，必须标脏，关闭时才会提示
        if (!doc.path) nameUntitledTab(tab);
        if (snapshotSizeOverBudget(doc)) tab._snapSkipped = true;
        tabs.push(tab);
        restored++;
      } catch (e) {}
    }
    if (restored) {
      activeTab = Math.max(0, tabs.length - restored);  // 指向恢复的第一个页签，而非固定 0
      const host = $('grid-scroll'); if (host) { host.scrollTop = 0; host.scrollLeft = 0; }
      renderTabs(); renderSheetBar(); renderGrid(); refreshStatus();
      toast(`已恢复 ${restored} 个表格`);
      return true;
    }
    await clearSnapshots();   // 快照内容全部损坏/无效，清掉避免反复提示
  } catch (e) {}
  return false;
}

// ============ 关闭流程 ============
let handlingClose = false;
let closeChoiceResolve = null;

function askCloseChoice(names) {
  $('close-dirty-names').textContent = names;
  $('close-panel').classList.remove('hidden');
  // 默认焦点放在“取消”，回车不会误触退出
  setTimeout(() => { try { $('close-cancel').focus(); } catch (e) {} }, 0);
  return new Promise(resolve => { closeChoiceResolve = resolve; });
}
function finishCloseChoice(choice) {
  const panel = $('close-panel');
  if (!panel) return;
  panel.classList.add('hidden');
  if (closeChoiceResolve) {
    const resolve = closeChoiceResolve;
    closeChoiceResolve = null;
    resolve(choice);
  }
}

async function handleClose() {
  if (handlingClose) return;
  handlingClose = true;
  finishEdit();
  const dirty = tabs.filter(t => t.dirty);
  if (dirty.length) {
    const names = dirty.map(t => tabName(t)).join('、');
    const choice = await askCloseChoice(names);
    if (choice === 'cancel') { handlingClose = false; return; }
    if (choice === 'save') {
      // 保存全部：任一失败则中止关闭，回到界面
      for (const t of dirty) {
        const idx = tabs.indexOf(t);
        activeTab = idx;
        if (t.doc.readonly) {
          alert('「' + tabName(t) + '」是只读表格，无法写回原文件。\n请先导出需要的表格，或选择“不保存，直接退出”。');
          switchTab(idx);
          handlingClose = false;
          return;
        }
        if (t.doc.path) {
          try {
            const se = saveEnc(t.doc);
            const saved = await invoke('save_csv', { path: t.doc.path, doc: t.doc, encoding: se.encoding, bom: se.bom, delim: t.doc.delimiter });
            t.doc = saved; markDirty(false);
          } catch (e) {
            alert('保存失败：' + tabName(t) + '\n' + e);
            switchTab(idx);
            handlingClose = false;
            return;
          }
        } else {
          // 未命名表格：逐个弹出保存对话框选择位置，保存成功才继续，取消则中止关闭
          try {
            const se = saveEnc(t.doc);
            const saved = await invoke('save_csv_as', {
              doc: t.doc, encoding: se.encoding, bom: se.bom, delim: t.doc.delimiter,
              defaultName: (t.name || '未命名') + '.csv',
            });
            t.doc = saved;
            t.name = saved.path.split(/[\\/]/).pop();
            t.untitledNo = 0;
            markDirty(false);
            addRecent(saved.path);
          } catch (e) {
            if (String(e).includes('未选择')) {
              switchTab(idx);
              handlingClose = false;
              return;
            }
            alert('保存失败：' + tabName(t) + '\n' + e);
            switchTab(idx);
            handlingClose = false;
            return;
          }
        }
      }
      // 保存成功后没有未保存内容，writeSnapshotNow 会清掉旧快照
      await writeSnapshotNow();
    } else {
      // 用户明确选择不保存：清掉旧快照再退出，避免下次启动误提示恢复
      await clearSnapshots();
    }
  } else {
    // 无脏表格正常退出：清掉可能残留的旧快照
    await clearSnapshots();
  }
  try { await invoke('force_close'); } catch (e) {
    handlingClose = false;
  }
}

// 注册 Tauri 窗口关闭拦截（withGlobalTauri=true 时 API 在 window.__TAURI__.window）
async function setupCloseHandler() {
  const api = window.__TAURI__?.window || window.__TAURI__?.webviewWindow;
  if (!api || !api.getCurrentWindow) return;
  try {
    const win = api.getCurrentWindow();
    if (typeof win.onCloseRequested === 'function') {
      await win.onCloseRequested((event) => {
        if (event.preventDefault) event.preventDefault();
        handleClose();
      });
    } else if (window.__TAURI__?.event?.listen) {
      await window.__TAURI__.event.listen('tauri://close-requested', () => handleClose());
    }
  } catch (e) {}
}

// 文件拖放：Tauri 2 的原生拖放事件（HTML5 File.path 在 WebView2 里拿不到真实路径）。
// 保留 bindEvents 里的 HTML5 拖放作为浏览器预览兜底。
async function setupDragDrop() {
  try {
    const wvApi = window.__TAURI__?.webviewWindow;
    const winApi = window.__TAURI__?.window;
    const win = wvApi?.getCurrentWebviewWindow ? wvApi.getCurrentWebviewWindow()
      : (winApi?.getCurrentWindow ? winApi.getCurrentWindow() : null);
    if (!win || typeof win.onDragDropEvent !== 'function') return;
    await win.onDragDropEvent((event) => {
      const p = event && event.payload;
      if (p && p.type === 'drop' && Array.isArray(p.paths) && p.paths.length) {
        openFromPath(p.paths[0]);
      }
    });
  } catch (e) {}
}

// 纯浏览器环境兜底
window.addEventListener('beforeunload', (e) => {
  if (tabs.some(t => t.dirty)) { e.preventDefault(); e.returnValue = ''; }
});

// ============ 事件绑定 ============
function bindEvents() {
  $('btn-open').addEventListener('click', openFile);
  $('btn-save').addEventListener('click', doSave);
  $('btn-toexcel').addEventListener('click', doExportExcel);
  $('btn-settings').addEventListener('click', openSettings);
  $('btn-top').addEventListener('click', () => { $('grid-scroll').scrollTop = 0; });
  $('btn-bottom').addEventListener('click', () => { const h = $('grid-scroll'); h.scrollTop = h.scrollHeight; });

  // 查找栏
  $('btn-find').addEventListener('click', openFind);
  $('find-next').addEventListener('click', () => findNext(1));
  $('find-prev').addEventListener('click', () => findNext(-1));
  $('find-close').addEventListener('click', closeFind);
  $('find-input').addEventListener('input', () => {
    collectHits($('find-input').value);
    if (findState.hits.length) gotoHit(0); else renderGrid();
  });
  $('find-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); findNext(e.shiftKey ? -1 : 1); }
  });
  // 替换栏
  $('btn-replace').addEventListener('click', () => openFind(true));
  $('find-replace-toggle').addEventListener('click', () => {
    const rep = $('replace-row');
    rep.classList.toggle('hidden');
    if (!rep.classList.contains('hidden')) $('replace-input').focus();
  });
  $('replace-one').addEventListener('click', replaceOne);
  $('replace-all').addEventListener('click', replaceAll);
  $('replace-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
  });

  // 冻结首列 / 格式菜单（工具栏）
  $('btn-freeze').addEventListener('click', toggleFreezeFirst);
  const fmtBtn = $('btn-format'), fmtMenu = $('format-menu');
  if (fmtBtn && fmtMenu) {
    fmtBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      fmtMenu.classList.toggle('hidden');
      $('ctx-menu').classList.add('hidden'); ctxMenuOpen = false;
    });
    fmtMenu.addEventListener('click', (e) => {
      const it = e.target.closest('[data-fmt]');
      if (!it) return;
      transformSelection(it.dataset.fmt);
      fmtMenu.classList.add('hidden');
    });
    document.addEventListener('click', (e) => {
      if (!e.target.closest('#format-menu') && !e.target.closest('#btn-format')) fmtMenu.classList.add('hidden');
    });
  }

  // 右键菜单项
  const ctx = $('ctx-menu');
  ctx.addEventListener('click', (e) => {
    const it = e.target.closest('[data-act]');
    if (!it || it.classList.contains('disabled')) return;
    const act = it.dataset.act;
    closeCtxMenu();
    if (act === 'ins-row-above') insertRow(true);
    else if (act === 'ins-row-below') insertRow(false);
    else if (act === 'ins-col-left') insertCol(true);
    else if (act === 'ins-col-right') insertCol(false);
    else if (act === 'del-rows') deleteRows();
    else if (act === 'del-cols') deleteCols();
  });

  $('grid-scroll').addEventListener('scroll', () => {
    onGridScroll();
    if (ctxMenuOpen) closeCtxMenu();
  });
  // resize 节流：拖拽窗口时每个 resize 事件都全量重建网格（实测 28ms/次，连发会卡）。
  // 借鉴简记的防抖思路，用 rAF 合并同一帧内的多次事件。
  let resizeRaf = 0;
  window.addEventListener('resize', () => {
    if (resizeRaf) return;
    resizeRaf = requestAnimationFrame(() => { resizeRaf = 0; renderGrid(); });
  });

  // 框选：事件委托到网格容器（虚拟滚动重绘不影响绑定）
  const gc = $('grid-content');
  // 点表头排序（表头是 sticky 的，click 委托到容器）
  gc.addEventListener('click', (e) => {
    if (e.target.closest('.col-resize-grip')) return;  // 拖列宽手柄不触发排序
    const head = e.target.closest('.grid-colhead');
    if (head) { sortByCol(+head.dataset.col); return; }
  });
  // 列宽拖拽与框选：只响应鼠标左键；右键交给 contextmenu，避免重置多选选区
  gc.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const grip = e.target.closest('.col-resize-grip');
    if (grip) {
      e.preventDefault(); e.stopPropagation();
      const c = +grip.dataset.col;
      if (!Number.isInteger(c)) return;
      colResize = { col: c, startX: e.clientX, startW: colW(c) };
      document.body.classList.add('resizing-col');
      return;
    }
    const cell = e.target.closest('.grid-cell');
    if (!cell) return;
    const r = +cell.dataset.row, c = +cell.dataset.col;
    if (!Number.isInteger(r) || !Number.isInteger(c)) return;
    e.preventDefault();
    onCellDown(r, c, e);
  });
  // 快速拖动或指针移出网格/窗口时继续延伸选区；靠近边缘由 rAF 自动滚动
  document.addEventListener('mousemove', (e) => {
    if (!dragging || !dragPointer) return;
    if (!dragMoved && dragOrigin &&
        (Math.abs(e.clientX - dragOrigin.x) > 2 || Math.abs(e.clientY - dragOrigin.y) > 2)) {
      dragMoved = true;
    }
    dragPointer.x = e.clientX;
    dragPointer.y = e.clientY;
    applyDragSelection(e.clientX, e.clientY);
  });
  // 拖拽到窗口外松开也能结束框选 / 结束列宽调整
  document.addEventListener('mousemove', onColResizeMove);
  document.addEventListener('mouseup', () => { resetDrag(); onColResizeEnd(); });
  window.addEventListener('blur', () => { resetDrag(); onColResizeEnd(); closeCtxMenu(); });
  window.addEventListener('resize', closeCtxMenu);

  // 右键菜单：选区内右键保留原多选；选区外右键先选中该单元格再弹菜单
  gc.addEventListener('contextmenu', (e) => {
    const cell = e.target.closest('.grid-cell');
    if (!cell) return;
    const r = +cell.dataset.row, c = +cell.dataset.col;
    if (!Number.isInteger(r) || !Number.isInteger(c)) return;
    e.preventDefault();
    if (!isCellInSel(r, c)) {
      finishEdit();
      resetDrag();
      selAnchor = { r, c };
      sel = { r, c };
      updateSelStatus();
      paintSelection();
    }
    openCtxMenu(e.clientX, e.clientY);
  });
  document.addEventListener('mousedown', (e) => {
    if (ctxMenuOpen && !e.target.closest('#ctx-menu')) closeCtxMenu();
  });

  $('btn-save-settings').addEventListener('click', saveSettings);
  // 关闭确认弹窗三个按钮
  $('close-save').addEventListener('click', () => finishCloseChoice('save'));
  $('close-discard').addEventListener('click', () => finishCloseChoice('discard'));
  $('close-cancel').addEventListener('click', () => finishCloseChoice('cancel'));
  document.querySelectorAll('[data-close]').forEach(el => {
    el.addEventListener('click', () => {
      const p = $(el.dataset.close);
      if (p === $('settings-panel') && p._restoreTheme) p._restoreTheme();
      p.classList.add('hidden');
    });
  });
  $('btn-clear-recent').addEventListener('click', () => {
    if (!cfg.recentFiles.length) { toast('最近记录已是空的'); return; }
    if (!confirm('确定清空最近文件记录？不会删除任何文件。')) return;
    cfg.recentFiles = []; saveConfig(); renderRecentList(); toast('已清空最近记录');
  });
  $('btn-cleanup').addEventListener('click', async () => {
    if (!confirm('确定清理缓存数据？\n\n只会删除崩溃快照与临时文件，不会删除你的表格文件、配置或窗口状态。')) return;
    try {
      const u = await invoke('cleanup_data');
      toast(`已清理 ${u.files} 个文件，释放 ${fmtSize(u.bytes)}`);
      const usage = await invoke('data_usage');
      $('usage-preview').textContent = `缓存占用：${usage.files} 个文件，${fmtSize(usage.bytes)}（快照 ${usage.snapshots} 份，临时 ${usage.temps} 个）`;
    } catch (e) { toast('清理失败：' + e, 3000); }
  });

  // 快捷键
  document.addEventListener('keydown', (e) => {
    const ctrl = e.ctrlKey || e.metaKey;
    if (ctrl && e.key.toLowerCase() === 'o') { e.preventDefault(); openFile(); }
    else if (ctrl && e.key.toLowerCase() === 's') { e.preventDefault(); doSave(); }
    else if (ctrl && e.key.toLowerCase() === 'f') { e.preventDefault(); openFind(); }
    else if (ctrl && e.key.toLowerCase() === 'h') { e.preventDefault(); openFind(true); }
    else if (ctrl && e.key.toLowerCase() === 'a' && !editing) { e.preventDefault(); selectAll(); }
    else if (ctrl && e.key.toLowerCase() === 'z' && !editing) { e.preventDefault(); doUndo(); }
    else if (ctrl && ((e.key.toLowerCase() === 'y') || (e.shiftKey && e.key.toLowerCase() === 'z')) && !editing) { e.preventDefault(); doRedo(); }
    // Ctrl+C / Ctrl+V 交给下方 copy/paste 事件统一处理（能拿 clipboardData，最可靠）
    else if (e.key === 'Delete' && !editing) { e.preventDefault(); clearSelection(); } else if (e.key === 'ArrowUp' && !editing) { e.preventDefault(); moveSel(-1, 0); }
    else if (e.key === 'ArrowDown' && !editing) { e.preventDefault(); moveSel(1, 0); }
    else if (e.key === 'ArrowLeft' && !editing) { e.preventDefault(); moveSel(0, -1); }
    else if (e.key === 'ArrowRight' && !editing) { e.preventDefault(); moveSel(0, 1); }
    else if (e.key === 'Escape') {
      if (ctxMenuOpen) { closeCtxMenu(); return; }
      const cp = $('close-panel');
      if (!cp.classList.contains('hidden')) { finishCloseChoice('cancel'); return; }
      if (findState.open) { closeFind(); return; }
      const sp = $('settings-panel');
      if (!sp.classList.contains('hidden')) {
        if (sp._restoreTheme) sp._restoreTheme();
        sp.classList.add('hidden');
      }
    }
  });

  // 系统剪贴板事件：copy 用 clipboardData 写入（比 execCommand 更贴合 WebView），
  // paste 直接读 clipboardData（无需 readText 权限），是粘贴的主通道。
  document.addEventListener('copy', (e) => {
    if (editing) return;
    const txt = selectionToTsv();
    if (!txt) return;
    if (e.clipboardData) {
      e.clipboardData.setData('text/plain', txt);
      e.preventDefault();
    } else {
      fallbackCopy(txt);
    }
    const b = selBounds();
    toast(`已复制 ${(b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1)} 个单元格`);
  });
  document.addEventListener('paste', (e) => {
    if (editing) return;
    const txt = e.clipboardData ? e.clipboardData.getData('text/plain') : '';
    if (txt) { e.preventDefault(); pasteText(txt); }
  });

  // 拖放打开文件
  document.addEventListener('dragover', (e) => e.preventDefault());
  document.addEventListener('drop', async (e) => {
    e.preventDefault();
    const f = e.dataTransfer.files[0];
    if (f && f.path) openFromPath(f.path);
  });
}

// ============ 初始化 ============
// 首帧就绪通知：窗口以 visible=false 创建，Rust 侧等收到 frontend_ready 才 show，
// 这样第一眼看到的就是画好的界面，不会先闪一帧白底（启动闪白）。
let readyNotified = false;
function notifyFrontendReady() {
  if (readyNotified) return;
  readyNotified = true;
  try { invoke('frontend_ready').catch(() => {}); } catch (e) {}
}

async function init() {
  // 兜底：脚本出现异常时也不让窗口一直藏着
  setTimeout(notifyFrontendReady, 1200);
  await loadConfig();
  applyTheme();
  bindEvents();
  await setupCloseHandler();
  await setupDragDrop();
  newBlankTab();
  // 等两帧：确保主题与空白页已经真正提交绘制后再显示窗口
  requestAnimationFrame(() => requestAnimationFrame(notifyFrontendReady));
  const restored = await tryRestoreSnapshot();
  // 命令行/文件关联启动参数
  try {
    const launch = await invoke('get_launch_file');
    if (launch) await openFromPath(launch);
  } catch (e) {}
  refreshTitle();
}

init();
