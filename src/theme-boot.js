/* 简表 —— 首屏防闪烁（FOUC）引导脚本
 *
 * 背景：主题的 data-theme 原本只在 app.js 的 applyTheme() 里写，
 * 而它要等 await loadConfig()（一次 IPC 往返）之后才执行。
 * 于是首帧先用 :root 默认的护眼米黄画一遍，配置回来再翻成用户真正的
 * 主题——暗色主题下会明显看到「亮色闪一下变暗」。
 *
 * 本脚本在样式表之前同步执行，从 localStorage 读回上次保存的主题，
 * 把 data-theme 写到 <html>，让第一帧就是最终配色。
 * 与 app.js 的 PAINT_CACHE_KEY / 字段严格一致；这里只读不写。
 */
(function () {
  var KEY = 'jianbiao.paint.v1';
  var theme = 'follow';

  // 1) 读缓存。任何异常（localStorage 被禁用 / 内容损坏）都退回跟随系统。
  //    注意只认 theme 字段：旧版跟随系统缓存里的 followSystem 可能与实际主题不一致，不能作为依据。
  try {
    var raw = localStorage.getItem(KEY);
    if (raw) {
      var o = JSON.parse(raw);
      if (o && typeof o === 'object' && typeof o.theme === 'string' && o.theme) theme = o.theme;
    }
  } catch (e) {}

  // 2) 跟随系统：用 prefers-color-scheme 现算，避免缓存陈旧画错明暗。
  try {
    if (theme === 'follow') {
      theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
        ? 'black' : 'white';
    }
  } catch (e) { theme = 'white'; }
  // 3) 只允许纯小写主题键；未知值直接不写 data-theme，让样式表落到 :root 默认的护眼米黄。
  if (!/^[a-z]{3,12}$/.test(String(theme))) theme = '';

  try {
    if (theme) document.documentElement.setAttribute('data-theme', theme);
  } catch (e) {}
})();