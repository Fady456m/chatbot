/* زرار شات عايم للموقع. الصق السطر ده قبل </body> في موقع العميل:
   <script src="https://YOUR-DOMAIN/widget.js" data-client="CLIENT-ID" data-color="#2b4acb"></script>   */
(function () {
  var s = document.currentScript;
  var base = new URL(s.src).origin;
  var client = (s.getAttribute('data-client') || 'main').toLowerCase(); // embeds from before multi-client had no data-client
  if (!/^[a-z0-9][a-z0-9-]{2,29}$/.test(client)) { if (window.console) console.error('widget.js: data-client غير صالح'); return; }
  var color = /^#[0-9a-fA-F]{6}$/.test(s.getAttribute('data-color') || '') ? s.getAttribute('data-color') : '#2b4acb';
  var btn = document.createElement('button');
  btn.type = 'button'; btn.setAttribute('aria-label', 'افتح الشات'); btn.textContent = '💬';
  btn.style.cssText = 'position:fixed;bottom:20px;left:20px;width:58px;height:58px;border-radius:50%;border:0;background:' + color + ';color:#fff;font-size:26px;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.25);z-index:2147483000';
  var box = document.createElement('div');
  box.style.cssText = 'position:fixed;bottom:90px;left:20px;width:360px;max-width:calc(100vw - 32px);height:540px;max-height:calc(100vh - 120px);border-radius:16px;overflow:hidden;box-shadow:0 8px 28px rgba(0,0,0,.28);z-index:2147483000;display:none;background:#fff';
  var f = document.createElement('iframe');
  f.title = 'شات الحجز'; f.style.cssText = 'width:100%;height:100%;border:0';
  box.appendChild(f);
  btn.addEventListener('click', function () {
    var open = box.style.display === 'none';
    if (open && !f.src) f.src = base + '/c/' + client + '?embed=1';
    box.style.display = open ? 'block' : 'none';
  });
  document.body.appendChild(box); document.body.appendChild(btn);
})();
