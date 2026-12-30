// Applies the saved colour theme before the page paints, so it never flashes green.
// A classic script: index.html loads it in <head>, ahead of the stylesheet.
(function () {
  try {
    var t = localStorage.getItem('uangku-2-theme');
    if (t && t !== 'hijau') document.documentElement.setAttribute('data-theme', t);
  } catch (e) { /* storage blocked: the default theme stays */ }
})();
