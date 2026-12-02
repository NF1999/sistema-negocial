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

const app = express();
app.use(express.json());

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

// Front-end (protótipo aprovado → evoluindo para o sistema real)
app.use(express.static(path.join(__dirname, '..', 'public')));

const port = process.env.PORT || 3000;
runMigrations()
  .catch((e) => console.error('Migrations erro (segue subindo o app):', e.message))
  .then(() => semeiaUsuarios())
  .catch((e) => console.error('Seed usuários erro:', e.message))
  .finally(() => app.listen(port, () => console.log(`Sistema Negocial rodando na porta ${port}`)));
