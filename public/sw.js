// Service worker do Sistema Negocial (app instalado, atalho e navegador).
//
// Abertura instantânea: as páginas e arquivos do sistema saem NA HORA do cache
// deste computador, mesmo com o servidor (Render Free) dormindo. Em paralelo o
// service worker busca a versão nova no servidor (isso também acorda o servidor);
// se a página mudou, avisa a tela, que se atualiza sozinha (ou oferece o botão).
// As chamadas de API ficam sempre com a rede (precisam do banco).
const C = 'neg-calc-v7';
const SHELL = ['/', '/index.html', '/app.html', '/portal.html', '/conversas.html', '/voz.js', '/moeda.js', '/boleto.js',
  '/manifest.json', '/app-icon.svg', '/icon.svg', '/favicon.ico', '/icon-180.png'];
// Só guarda respostas que vieram do nosso servidor (o Express marca com X-Negocial).
// Assim nunca guardamos uma página de "acordando" do provedor no lugar do sistema.
const nossa = (r) => r && r.ok && r.type === 'basic' && r.headers.get('X-Negocial') === '1';

self.addEventListener('install', (e) => {
  self.skipWaiting();
  e.waitUntil(caches.open(C).then((c) => Promise.all(SHELL.map((u) =>
    fetch(u, { cache: 'no-store' }).then((r) => (nossa(r) ? c.put(u, r) : null)).catch(() => {})))));
});
self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    // aproveita o que já estava guardado na versão anterior (abre rápido já na 1ª vez depois do deploy)
    const ks = await caches.keys();
    const nova = await caches.open(C);
    for (const k of ks) {
      if (k === C) continue;
      try {
        const velha = await caches.open(k);
        for (const req of await velha.keys()) {
          if (!(await nova.match(req))) { const r = await velha.match(req); if (r) await nova.put(req, r); }
        }
      } catch (err) { /* ignora */ }
      await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

const PAGINA_INICIANDO = () => new Response(
  '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Iniciando…</title></head>' +
  '<body style="background:#0f0f0f;color:#e8e8e8;font-family:Arial,Helvetica,sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
  '<div style="max-width:420px;padding:28px">' +
  '<div style="width:46px;height:46px;border:4px solid #333;border-top-color:#F5C518;border-radius:50%;margin:0 auto 20px;animation:sp 1s linear infinite"></div>' +
  '<h2 style="color:#F5C518;margin:0 0 10px">Iniciando o sistema…</h2>' +
  '<p style="line-height:1.6;color:#cfcfcf">O servidor estava em repouso e está ligando. No primeiro acesso leva cerca de <b>30 segundos</b> — depois fica rápido. Entra sozinho assim que ficar pronto.</p>' +
  '<style>@keyframes sp{to{transform:rotate(360deg)}}</style>' +
  '<script>(function(){function chk(){fetch("/api/health",{cache:"no-store"}).then(function(r){return r.ok?r.json():null;}).then(function(d){if(d&&d.ok){location.reload();}else{setTimeout(chk,3000);}}).catch(function(){setTimeout(chk,3000);});}setTimeout(chk,2500);})();</script>' +
  '</div></body></html>',
  { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

// chave do cache: navegação para "/" ou "/index.html" é a mesma página
function chave(u) { return (u.pathname === '/' ? '/index.html' : u.pathname); }

async function avisaSeMudou(path, antiga, nova) {
  if (!antiga || !nova) return;
  const ea = antiga.headers.get('ETag'), en = nova.headers.get('ETag');
  let mudou;
  if (ea && en) mudou = ea !== en;
  else mudou = (await antiga.clone().text()) !== (await nova.clone().text());
  if (!mudou) return;
  const cs = await self.clients.matchAll({ type: 'window' });
  cs.forEach((cl) => { try { if (chave(new URL(cl.url)) === path) cl.postMessage({ tipo: 'nova-versao', path }); } catch (e) { /* */ } });
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const u = new URL(req.url);
  if (u.origin !== self.location.origin) return;
  if (u.pathname.indexOf('/api/') === 0 || u.pathname.indexOf('/vendor/') === 0 || req.method !== 'GET') return; // rede cuida das APIs (e das bibliotecas grandes de OCR)
  if (u.pathname === '/sw.js') return;
  const path = chave(u);
  e.respondWith((async () => {
    const cache = await caches.open(C);
    const guardada = await cache.match(path, { ignoreSearch: true });
    // busca a versão nova em segundo plano (acorda o servidor e atualiza o cache)
    const daRede = fetch(u.pathname + u.search, { cache: 'no-store', credentials: 'same-origin' }).then(async (r) => {
      if (nossa(r)) {
        await cache.put(path, r.clone());
        await avisaSeMudou(path, guardada, r);
      }
      return r;
    });
    if (guardada) { e.waitUntil(daRede.catch(() => {})); return guardada; } // NA HORA
    // ainda não há nada guardado: espera a rede, mas não deixa a tela em branco
    if (req.mode === 'navigate') {
      const timeout = new Promise((res) => setTimeout(() => res(null), 4000));
      const r = await Promise.race([daRede.catch(() => null), timeout]);
      if (r && nossa(r)) return r;
      e.waitUntil(daRede.catch(() => {}));
      return PAGINA_INICIANDO();
    }
    try { return await daRede; } catch (err) { return new Response('', { status: 504 }); }
  })());
});
