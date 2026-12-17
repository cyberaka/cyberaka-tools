// Applies the saved theme before first paint, so the page doesn't flash the wrong colours.
(function () {
  var pref = 'auto';
  try { pref = localStorage.getItem('md-server:theme') || 'auto'; } catch (e) { /* private mode */ }
  var dark = pref === 'dark' || (pref === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
