# 简表

> 轻量、离线的 Windows CSV / Excel 表格查看与编辑器。

**[下载最新版](https://github.com/xzb2027/jianbiao/releases/latest)** · 安装包 `Jianbiao_v2027.1.2_Setup.exe` / 绿色版 `Jianbiao_v2027.1.2_Portable.zip`

- **平台**：Windows 10/11 x64
- **Code signing policy**：[签名政策（CODE_SIGNING_POLICY.md）](CODE_SIGNING_POLICY.md)
- **技术栈**：Tauri 2 + Rust + 原生 JavaScript
- **数据**：本地文件；优先写程序目录 `data\`，否则回退到 `%APPDATA%\com.jianbiao.viewer`
- **界面**：7 套固定主题 + 跟随系统

![简表主界面](docs/previews/main.png)

## 这是什么

简表是给日常查看、核对和轻量编辑表格用的本地工具：支持多页签处理 CSV / TSV / TXT，能只读预览常见 Excel 工作簿，也能在十万行的大表里流畅滚动。文件只在本机打开和保存，不上传、不联网。

## 快速开始

1. 打开 [Releases](https://github.com/xzb2027/jianbiao/releases/latest) 下载安装包或绿色版。
2. 安装版按向导安装；绿色版解压后直接运行 `简表.exe`。
3. 打开或拖入 CSV / Excel 文件即可开始查看和编辑。

## 功能

- 多页签查看/编辑 CSV、TSV、TXT，自动识别 UTF-8 / UTF-8 BOM / UTF-16LE / UTF-16BE / GBK 编码，保存时默认沿用原编码（可在设置中指定固定保存编码）
- 只读预览 Excel（xlsx / xlsm / xls / xlsb / ods）多工作表，可导出为新的 xlsx；工作表按 A1 补齐后的范围超过 200 万单元格会明确提示拒绝，避免内存耗尽（xlsx/xlsb 边读边校验；.ods 由解析库先整本读入，超大文件仍可能占用较多内存）
- 大表双向虚拟滚动，十万行也能流畅浏览；支持冻结首列、拖动列宽、选中区域统计
- 查找替换、列排序、插入/删除行列、撤销重做（每个页签 50 步；按改动行/列差量记录，不再每次编辑整表拷贝）
- TSV 复制粘贴、从 Excel 直接粘贴多行多列
- 空白页签依次命名「未命名1」「未命名2」…，有未保存修改时在文件名后紧跟 `*`，保存后显示实际文件名并去掉星号
- 未保存修改 30 秒写崩溃快照，异常退出后启动时询问恢复；正常保存或退出会清理旧快照。快照预算按序列化估算约 3 MB（实际 JSON 约 5 MB）或单元格超过 40 万时跳过自动快照（避免卡顿和磁盘暴涨），状态栏显示「自动备份已暂停」并提示手动保存
- 关闭有未保存修改的窗口时弹出三选一确认框：保存并退出 / 不保存直接退出 / 取消
- 文件拖放打开（支持 Tauri 原生拖放事件）
- 设置弹窗：CSV 保存编码与默认分隔符、主题、字体、字号、最近文件数量、缓存清理

## 行为说明

- **UTF-16 识别需带 BOM**（`FF FE` / `FE FF`）；无 BOM 的 UTF-16 会按 UTF-8/GBK 处理，请先转为带 BOM 的 UTF-16 或 UTF-8。
- **换行符归一化**：读取时 CRLF、单独 CR 以及单元格内换行统一转为 LF，保存时统一写 LF，不做原样换行符往返。
- **编码与 BOM**：编码设为「自动（沿用原文件编码）」时，已有 CSV 保存沿用原文件编码与 BOM 状态；新建空白表默认按 UTF-8 保存，是否带 BOM 跟随「导出带 BOM」勾选（默认勾选）。显式选 `UTF-8 with BOM` 恒带 BOM，`GBK` 不带 BOM，显式 `UTF-8` 看复选框。
- **分隔符**：设置里的「分隔符」只作为新建空白表的默认值；打开已有 CSV 时自动探测并沿用该文件自己的分隔符。
- **体积上限**：CSV 打开上限 200 MB，同时限制最多 100 万行、200 万个单元格；Excel 只读预览按 A1 补齐后的工作表范围最多 200 万个单元格，超限会在分配整表内存前提示拒绝（.ods 由解析库先整本读入，超大文件仍可能占用较多内存）。

## 快捷键

| 快捷键 | 功能 |
| --- | --- |
| Ctrl+O / Ctrl+S | 打开 / 保存 |
| Ctrl+F / Ctrl+H | 查找 / 替换 |
| Ctrl+Z / Ctrl+Y | 撤销 / 重做 |
| Ctrl+C / Ctrl+V | 复制 / 粘贴（Tab 分隔，可直接与 Excel 互通） |
| Ctrl+A | 全选当前表格 |
| Delete | 清空选中单元格 |

## 目录

```text
简表/
  VERSION.txt          版本号（单一来源）
  README.md            本文件
  编译指南.md          编译、打包与排错
  build.ps1            一键校验、测试、编译、打包
  installer.nsi        NSIS 安装脚本
  installer-assets/    安装向导品牌图（header.bmp / welcome.bmp）
  src/                 前端成品与资源（index.html / app.js / styles.css / theme-boot.js）
  src-tauri/           Rust 后端、Tauri 配置、图标、权限与单元测试
```

说明：前端使用原生 HTML/CSS/JS，直接改 `src\` 下文件即可，不需要 Node.js 或 npm。

## 数据目录

按以下顺序选择：

1. 程序所在目录下的 `data\`，写入探测通过才使用（绿色版优先就地保存）
2. 否则回退到 `%APPDATA%\com.jianbiao.viewer`

目录内包含 `config.json`、`window_state.json` 与 `snapshots\` 崩溃快照。

卸载时安装器会询问是否删除 `$INSTDIR\data` 与 `%APPDATA%\com.jianbiao.viewer`，默认保留；静默卸载也保留数据。

## 安装与卸载

- 安装包默认装到 `C:\Program Files\简表`，可自选目录；需要管理员权限。
- 安装时会先备份旧 `简表.exe`，替换失败会自动回滚并提示，不会出现「提示安装完成但仍是旧版」。
- 卸载入口在「设置 → 应用 → 已安装的应用」，或安装目录下的 `uninstall.exe`。
- 简表不注册文件关联，卸载不会改动系统里其他文件的打开方式。

## 测试与数据参考

测试环境：Windows 11 LTSC x64，2026-12-25；界面截图使用匿名样例数据，不含个人文件。

| 项目 | 结果 | 说明 |
| --- | --- | --- |
| Rust 单元测试 | 27 / 27 通过 | `cargo test`，用时 0.03s，0 失败 |
| CSV 实机复核 | 通过 | 匿名样例 12 行 × 6 列，UTF-8-BOM 编码与逗号分隔识别正常 |
| 空载启动（2026-12-31 本机实测） | 中位数 603.5 ms（589.9–603.5 ms） | 进程未运行到主窗口可见且可响应，3 轮中位数；空载私有工作集约 96.8 MB |
| 10 万行 CSV 加载（2026-12-31 本机实测） | 中位数 1064.7 ms（1029.6–1078.3 ms） | 10.5 MB、100,000 行 × 10 列；加载后私有工作集约 152–156 MB、提交约 262–298 MB，空闲 CPU 0–10 ms/秒 |

大表场景采用双向虚拟滚动；上述性能实测环境、方法与完整数据见 [docs/性能测试记录.md](docs/性能测试记录.md)。

## 构建

见《编译指南.md》。简表源码根目录执行：

```powershell
pwsh -ExecutionPolicy Bypass -File .\build.ps1
```

只做版本与文件完整性检查（不需要编译工具链）：

```powershell
pwsh -ExecutionPolicy Bypass -File .\build.ps1 -CheckOnly
```

## 维护说明

本项目为个人业余项目，无法及时回复反馈，敬请谅解。

## 许可证

本项目以 MIT 许可发布，详见 [LICENSE](LICENSE)。
所用第三方组件的许可与来源见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

## 同作者的其他开源项目

- **简账** — 本地记账与财务看板（Android 记账 + Windows 只读看板）：[xzb2027/jiancai](https://github.com/xzb2027/jiancai)
- **简记** — 轻量、完全离线的 Windows Markdown 编辑器：[xzb2027/jianji](https://github.com/xzb2027/jianji)
- **简聊** — 轻量、本地的 Windows / Android AI 对话助手：[xzb2027/jianliao](https://github.com/xzb2027/jianliao)
- **简压** — Windows 本地压缩 / 解压工具（7-Zip 内核 + WPF 界面）：[xzb2027/jianya](https://github.com/xzb2027/jianya)
- **简示** — Windows 输入状态指示器（仅在可编辑输入框光标旁显示）：[xzb2027/jianshi](https://github.com/xzb2027/jianshi)
- **UWF 系统保护控制台** — Windows 11 LTSC 统一写入筛选器（UWF）图形控制台：[xzb2027/uwfconsole](https://github.com/xzb2027/uwfconsole)
- **MPV配置** — 轻量、好看的 Windows mpv 播放器配置包（悬浮控制条 + 快捷键 + 音频模式）：[xzb2027/mpv-config](https://github.com/xzb2027/mpv-config)
