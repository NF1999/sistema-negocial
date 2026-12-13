'use strict';
// Converte uma página HTML (carta, boletos) em PDF no servidor, com o mesmo Chromium enxuto do robô da Serasa.
async function chromiumServidor() {
  try { return (await import('@sparticuz/chromium')).default; } catch (e) { return null; }
}
async function abre() {
  const pw = require('playwright-core');
  let executablePath = process.env.PDF_CHROMIUM_PATH || process.env.SERASA_CHROMIUM_PATH || null;
  let args = ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'];
  if (!executablePath) {
    const sp = await chromiumServidor();
    if (sp) { executablePath = await sp.executablePath(); args = sp.args; }
  }
  return pw.chromium.launch({ executablePath: executablePath || undefined, args, headless: true });
}
// htmls: [{ nome, html }] -> [{ nome, buffer }] (abre o navegador uma vez só)
async function htmlsParaPdf(htmls) {
  if (!htmls.length) return [];
  const browser = await abre();
  try {
    const out = [];
    for (const h of htmls) {
      const page = await browser.newPage();
      // o PDF só usa o que vem dentro do próprio HTML e imagens/fontes da internet:
      // nunca arquivos do servidor nem endereços internos
      await page.route('**/*', (route) => {
        const u = route.request().url();
        if (/^(data|blob|about):/i.test(u)) return route.continue();
        let h = ''; try { const x = new URL(u); if (!/^https?:$/.test(x.protocol)) return route.abort(); h = x.hostname; } catch (e) { return route.abort(); }
        if (/^(localhost|0\.0\.0\.0|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?$|metadata)/i.test(h)) return route.abort();
        return route.continue();
      });
      await page.setContent(h.html, { waitUntil: 'load', timeout: 30000 });
      const buffer = await page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true });
      await page.close();
      out.push({ nome: h.nome, buffer });
    }
    return out;
  } finally { await browser.close().catch(() => {}); }
}
module.exports = { htmlsParaPdf };
