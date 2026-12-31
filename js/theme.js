// Applies the saved colour theme before the page paints, so it never flashes.
// A classic script: index.html loads it in <head>, ahead of the stylesheet.
// Netral, the default, needs no attribute; Grafit (before 1.7) became Netral.
(function () {
  try {
    var t = localStorage.getItem('uangku-2-theme');
    if (t && t !== 'netral' && t !== 'grafit') document.documentElement.setAttribute('data-theme', t);
  } catch (e) { /* storage blocked: the default theme stays */ }
})();
