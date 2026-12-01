'use strict';
// UTILITÁRIOS — configurações do sistema. Começa com Parâmetros da empresa (Negocial e NF).
const express = require('express');
const { query } = require('../db');
const { exigeLogin, exigeDiretoria } = require('../auth');
const router = express.Router();

const CAMPOS = ['razao_social', 'nome_fantasia', 'cnpj', 'endereco', 'bairro', 'cidade', 'uf', 'cep', 'telefone', 'email', 'pix_chave'];

// GET /empresas -> parâmetros das duas empresas (Negocial oficial e NF)
router.get('/empresas', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select id, oficial, ${CAMPOS.join(', ')} from empresa order by oficial desc, id`)).rows;
    res.json({ empresas: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PUT /empresas/:id -> atualiza os parâmetros de uma empresa (só Diretoria)
router.put('/empresas/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'id inválido' });
    const sets = [], vals = [];
    for (const c of CAMPOS) {
      if (req.body[c] !== undefined) {
        vals.push(c === 'uf' ? String(req.body[c] || '').toUpperCase().slice(0, 2) || null : (req.body[c] === '' ? null : req.body[c]));
        sets.push(`${c} = $${vals.length}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nada para salvar' });
    vals.push(id);
    const r = (await query(`update empresa set ${sets.join(', ')} where id = $${vals.length} returning id`, vals)).rows[0];
    if (!r) return res.status(404).json({ error: 'Empresa não encontrada' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
