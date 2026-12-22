'use strict';
// Datas do sistema sempre no horário da Bahia (o servidor do Render roda em UTC; às 21h na Bahia
// já seria "amanhã" e títulos que vencem hoje apareciam como vencidos). Pedido do Leo, 08/12.
process.env.TZ = process.env.TZ || 'America/Bahia';
require('dotenv').config();
const path = require('path');
const fs = require('fs');
const express = require('express');
const operacoes = require('./routes/operacoes');
const cadastro = require('./routes/cadastro');
const auth = require('./routes/auth');
const portal = require('./routes/portal');
const agenda = require('./routes/agenda');
const cobranca = require('./routes/cobranca');
const google = require('./routes/google');
const mail = require('./routes/mail');
const config = require('./routes/config');
const credito = require('./routes/credito');
const conciliacao = require('./routes/conciliacao');
const whatsapp = require('./routes/whatsapp');
const { portaoApi, semeiaUsuarios } = require('./auth');
const { runMigrations } = require('./migrate');
const { docsNaResposta } = require('./formato');

const app = express();
app.disable('x-powered-by');
// Cabeçalhos de segurança em todas as respostas: só HTTPS, o navegador não "adivinha" tipo de
// arquivo, o sistema não pode ser aberto dentro de página de terceiros (clickjacking) e o
// endereço das telas não vaza para outros sites.
app.use((req, res, next) => {
  res.set({
    'Strict-Transport-Security': 'max-age=31536000',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(self), microphone=(self), geolocation=()',
  });
  if (req.path.startsWith('/api/')) res.set('Cache-Control', 'no-store'); // dados nunca ficam em cache
  next();
});
// o aviso de cessão por e-mail leva a carta e os boletos (HTML) no corpo: limite maior só nessa rota
app.use('/api/operacoes/borderos/:id/aviso-email', express.json({ limit: '15mb' }));
app.use('/api/operacoes/borderos/:id/envio-cedente', express.json({ limit: '15mb' }));
// PDF para o WhatsApp: cada boleto tem ~12 KB de HTML, passa fácil do limite padrão de 100 KB
app.use('/api/cobranca/pdf', express.json({ limit: '15mb' }));
app.use('/api/auth/assinatura', express.json({ limit: '4mb' }));
app.use('/api/auth/foto', express.json({ limit: '2mb' }));
app.use('/api/conciliacao', express.json({ limit: '25mb' }));
app.use('/api/config/colaboradores', express.json({ limit: '2mb' }));
// cheques pela foto (Geraldo): a foto vai no corpo, em base64
app.use('/api/credito/cheques', express.json({ limit: '15mb' }));
// aviso da Meta (WhatsApp): o corpo fica cru, porque a assinatura é conferida sobre os bytes originais
app.use('/api/whatsapp/webhook', express.raw({ type: () => true, limit: '4mb' }));
app.use('/api/whatsapp/borderos', express.json({ limit: '15mb' }));
app.use(express.json());
// CPF/CNPJ sempre formatado nas respostas (no banco ficam só os dígitos)
app.use('/api', docsNaResposta);

// toda a API exige login; cedente só alcança o portal (ver auth.portaoApi)
app.use('/api', portaoApi);

// API
app.use('/api/auth', auth);
app.use('/api/operacoes', operacoes);
app.use('/api/cadastro', cadastro);
app.use('/api/portal', portal);
app.use('/api/agenda', agenda);
app.use('/api/cobranca', cobranca);
app.use('/api/google', google);
app.use('/api/mail', mail);
app.use('/api/config', config);
app.use('/api/credito', credito);
app.use('/api/conciliacao', conciliacao);
app.use('/api/whatsapp', whatsapp);

app.get('/api/health', (req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

// Bibliotecas de leitura de imagem (OCR) e de PDF servidas pelo próprio app (sem CDN externa)
const modDir = (m) => path.dirname(require.resolve(m));
app.use('/vendor/tesseract', express.static(modDir('tesseract.js/dist/tesseract.min.js'), { maxAge: '30d' }));
app.use('/vendor/tesseract-core', express.static(modDir('tesseract.js-core/package.json'), { maxAge: '30d' }));
app.use('/vendor/tessdata', express.static(path.join(modDir('@tesseract.js-data/por/package.json'), '4.0.0_best_int'), { maxAge: '30d' }));
app.use('/vendor/pdfjs', express.static(modDir('pdfjs-dist/build/pdf.min.js'), { maxAge: '30d' }));

// Front-end (protótipo aprovado → evoluindo para o sistema real)
// Marca as páginas do próprio sistema: o service worker só guarda no cache o que tem essa marca
// (nunca uma página de "acordando" do provedor). O sw.js sempre é revalidado.
app.use((req, res, next) => { res.set('X-Negocial', '1'); if (req.path === '/sw.js') res.set('Cache-Control', 'no-cache'); next(); });
// sw.js com a versão do cache amarrada ao conteúdo das telas: a cada deploy que muda uma tela, o sw.js
// muda junto, o navegador instala o service worker novo (já com as telas novas) e a página se recarrega
// sozinha. Antes o sw.js não mudava e a tela guardada da versão anterior continuava aparecendo.
const SW_SRC = (() => {
  try {
    const pub = path.join(__dirname, '..', 'public');
    const h = require('crypto').createHash('sha1');
    ['index.html', 'app.html', 'portal.html', 'conversas.html', 'moeda.js', 'boleto.js', 'voz.js'].forEach((f) => {
      try { h.update(fs.readFileSync(path.join(pub, f))); } catch (e) { /* arquivo opcional */ }
    });
    const ver = h.digest('hex').slice(0, 10);
    return fs.readFileSync(path.join(pub, 'sw.js'), 'utf8').replace(/const C = '[^']*';/, `const C = 'neg-${ver}';`);
  } catch (e) { return null; }
})();
app.get('/sw.js', (req, res, next) => {
  if (!SW_SRC) return next();
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.send(SW_SRC);
});
app.use(express.static(path.join(__dirname, '..', 'public')));

const port = process.env.PORT || 3000;
runMigrations()
  .catch((e) => console.error('Migrations erro (segue subindo o app):', e.message))
  .then(() => semeiaUsuarios())
  .catch((e) => console.error('Seed usuários erro:', e.message))
  .finally(() => app.listen(port, () => {
    console.log(`Sistema Negocial rodando na porta ${port}`);
    // WhatsApp: PDFs enviados há mais de 60 dias saem do banco (o sistema gera de novo)
    const limpaWa = () => require('./whatsapp').limpaEnviados().catch((e) => console.error('[whatsapp] limpeza:', e.message));
    setTimeout(limpaWa, 60000); setInterval(limpaWa, 24 * 3600 * 1000);
    // uma vez só: subpasta "Consultas" nas pastas de cedente/sacado que já existem no Drive
    setTimeout(() => {
      require('./routes/google').criaConsultasExistentes()
        .then((t) => { if (t) console.log('Drive: Consultas criadas em', t.pastas, 'pastas;', t.movidos, 'consultas movidas'); })
        .catch((e) => console.error('Drive Consultas (tenta de novo no próximo início):', e.message));
    }, 20000);
    // uma vez só: pastas do Drive de borderôs já transferidos de empresa vão para a pasta da empresa nova com o nº novo
    setTimeout(() => {
      require('./bordero_arquivos').realocaTransferidosUmaVez()
        .then((t) => { if (t) console.log('Drive: pastas de borderôs transferidos ajustadas:', t); })
        .catch((e) => console.error('Drive borderôs transferidos (tenta de novo no próximo início):', e.message));
    }, 30000);
  }));
