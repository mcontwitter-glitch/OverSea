(function () {
  var s = document.currentScript; if (!s) return;
  var slug = (s.getAttribute('data-slug') || '').toLowerCase();
  if (!/^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/.test(slug)) return;
  var ref = s.getAttribute('data-ref') || '';
  var src = 'https://multisea.io/embed/mint/?slug=' + encodeURIComponent(slug) + (ref ? ('&ref=' + encodeURIComponent(ref)) : '');
  var f = document.createElement('iframe');
  f.src = src;
  f.title = 'Mint on MultiSea';
  f.loading = 'lazy';
  f.setAttribute('allow', 'ethereum; clipboard-write');
  f.style.cssText = 'width:100%;max-width:420px;height:640px;border:0;border-radius:16px;overflow:hidden;background:#0b0b0b;';
  s.parentNode.insertBefore(f, s);
})();
