// Service worker mínimo: habilita instalar como app (PWA) e serve o shell offline.
// As chamadas de API ficam sempre com a rede (precisam do banco).
const C = 'neg-calc-v2';
const SHELL = ['/app.html', '/manifest.json', '/app-icon.svg'];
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
  const u = new URL(e.request.url);
  if (u.pathname.indexOf('/api/') === 0 || e.request.method !== 'GET') return; // rede cuida das APIs
  e.respondWith(fetch(e.request).then((r) => {
    const cp = r.clone(); caches.open(C).then((c) => c.put(e.request, cp)).catch(() => {});
    return r;
  }).catch(() => caches.match(e.request)));
});
