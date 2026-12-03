// Service worker: habilita instalar como app (PWA) e dá uma reserva offline segura.
// As chamadas de API ficam sempre com a rede (precisam do banco).
// Rede primeiro; se a rede falhar (ex.: deploy reiniciando o servidor), cai no cache,
// e para navegações SEMPRE devolve uma página (nunca resposta vazia -> nada de tela preta).
const C = 'neg-calc-v5';
const SHELL = ['/index.html', '/app.html', '/voz.js', '/moeda.js', '/manifest.json', '/app-icon.svg'];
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
  if (u.pathname.indexOf('/api/') === 0 || u.pathname.indexOf('/vendor/') === 0 || req.method !== 'GET') return; // rede cuida das APIs (e das bibliotecas grandes de OCR)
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
        return new Response(
          '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Iniciando…</title></head>' +
          '<body style="background:#0f0f0f;color:#e8e8e8;font-family:Arial,Helvetica,sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
          '<div style="max-width:420px;padding:28px">' +
          '<div style="width:46px;height:46px;border:4px solid #333;border-top-color:#F5C518;border-radius:50%;margin:0 auto 20px;animation:sp 1s linear infinite"></div>' +
          '<h2 style="color:#F5C518;margin:0 0 10px">Iniciando o sistema…</h2>' +
          '<p style="line-height:1.6;color:#cfcfcf">O servidor estava em repouso e está ligando. No primeiro acesso leva cerca de <b>30 segundos</b> — depois fica rápido. Entra sozinho assim que ficar pronto.</p>' +
          '<style>@keyframes sp{to{transform:rotate(360deg)}}</style>' +
          '<script>(function(){var t=0;function chk(){t++;fetch("/api/health",{cache:"no-store"}).then(function(r){if(r.ok){location.reload();}else{setTimeout(chk,3000);}}).catch(function(){setTimeout(chk,3000);});}setTimeout(chk,2500);})();</script>' +
          '</div></body></html>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
      }
      return new Response('', { status: 504 });
    })
  );
});
