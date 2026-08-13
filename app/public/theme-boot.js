// Apply the saved theme BEFORE the first paint.
//
// Loaded synchronously in <head>, ahead of the stylesheet. If this ran after the body
// rendered, a dark-theme user would get a white flash on every navigation — the classic
// "flash of unstyled theme". It is deliberately tiny and dependency-free for that reason.
//
// localStorage is the source of truth for the CURRENT tab; the server's copy (users.theme)
// is authoritative across devices and common.js reconciles the two once the session loads.
(function () {
  try {
    var theme = localStorage.getItem('hd_theme');
    // 'system' means "no attribute" — the stylesheet's prefers-color-scheme block then
    // decides, which is exactly what following the OS means.
    if (theme && theme !== 'system') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  } catch (e) {
    // Safari in private mode throws on localStorage. The default theme is correct.
  }
})();
