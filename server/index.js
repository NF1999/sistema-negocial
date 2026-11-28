'use strict';
require('dotenv').config();
const path = require('path');
const express = require('express');
const operacoes = require('./routes/operacoes');
const cadastro = require('./routes/cadastro');
const { runMigrations } = require('./migrate');

const app = express();
app.use(express.json());

// API
app.use('/api/operacoes', operacoes);
app.use('/api/cadastro', cadastro);

app.get('/api/health', (req, res) => res.json({ ok: true, ts: new Date().toISOString() }));

// Front-end (protótipo aprovado → evoluindo para o sistema real)
app.use(express.static(path.join(__dirname, '..', 'public')));

const port = process.env.PORT || 3000;
runMigrations()
  .catch((e) => console.error('Migrations erro (segue subindo o app):', e.message))
  .finally(() => app.listen(port, () => console.log(`Sistema Negocial rodando na porta ${port}`)));
