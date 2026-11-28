'use strict';
const express = require('express');
const { query } = require('../db');
const router = express.Router();

// Lista de borderôs (com filtro por empresa e período) — base do módulo OPERAÇÕES.
// Implementação completa entra quando o banco estiver carregado.
router.get('/borderos', async (req, res) => {
  try {
    const empresa = req.query.empresa ? Number(req.query.empresa) : null;
    const params = [];
    let where = '';
    if (empresa) { params.push(empresa); where = 'where b.empresa_id = $1'; }
    const { rows } = await query(
      `select b.id, b.empresa_id, b.nota_fiscal, b.dt_movimentacao,
              p.nome as cedente, b.valor_titulos, b.valor_liquido, b.situacao
         from bordero b
         left join pessoa p on p.id = b.cedente_id
         ${where}
         order by b.dt_movimentacao desc nulls last, b.id desc
         limit 100`,
      params
    );
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

module.exports = router;
