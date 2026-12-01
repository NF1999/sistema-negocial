// Service worker: habilita instalar como app (PWA) e dá uma reserva offline segura.
// As chamadas de API ficam sempre com a rede (precisam do banco).
// Rede primeiro; se a rede falhar (ex.: deploy reiniciando o servidor), cai no cache,
// e para navegações SEMPRE devolve uma página (nunca resposta vazia -> nada de tela preta).
const C = 'neg-calc-v3';
const SHELL = ['/index.html', '/app.html', '/manifest.json', '/app-icon.svg'];
self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then((c) => c.addAll(SHELL)).catch(() => {}));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(Promise.all([
    caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== C).map((k) => caches.delete(k)))),
    self.clients.claim(),
  ]));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const u = new URL(req.url);
  if (u.pathname.indexOf('/api/') === 0 || req.method !== 'GET') return; // rede cuida das APIs
  e.respondWith(
    fetch(req).then((r) => {
      if (r && r.ok && r.type === 'basic') {
        const cp = r.clone(); caches.open(C).then((c) => c.put(req, cp)).catch(() => {});
      }
      return r;
    }).catch(async () => {
      const cached = await caches.match(req);
      if (cached) return cached;
      if (req.mode === 'navigate') {
        return (await caches.match('/index.html'))
            || (await caches.match('/app.html'))
            || new Response('<!doctype html><meta charset="utf-8"><body style="background:#111;color:#eee;font-family:sans-serif;text-align:center;padding:40px"><h2>Reconectando ao servidor…</h2><p>Recarregue em alguns segundos.</p><script>setTimeout(function(){location.reload()},4000)</script>',
                 { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return new Response('', { status: 504 });
    })
  );
});
