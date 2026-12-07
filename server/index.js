'use strict';
require('dotenv').config();
const path = require('path');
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
const { portaoApi, semeiaUsuarios } = require('./auth');
const { runMigrations } = require('./migrate');
const { docsNaResposta } = require('./formato');

const app = express();
// o aviso de cessão por e-mail leva a carta e os boletos (HTML) no corpo: limite maior só nessa rota
app.use('/api/operacoes/borderos/:id/aviso-email', express.json({ limit: '15mb' }));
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
app.use(express.static(path.join(__dirname, '..', 'public')));

const port = process.env.PORT || 3000;
runMigrations()
  .catch((e) => console.error('Migrations erro (segue subindo o app):', e.message))
  .then(() => semeiaUsuarios())
  .catch((e) => console.error('Seed usuários erro:', e.message))
  .finally(() => app.listen(port, () => console.log(`Sistema Negocial rodando na porta ${port}`)));
