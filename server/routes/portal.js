'use strict';
// Portal do Cedente: o cedente entra com CNPJ + senha e vê os sacados dele,
// seus títulos e (quando o módulo de COBRANÇA existir) a 2ª via de boleto.
// Tudo é escopado ao cedente_id do token; não expõe Negocial/NF (sigiloso).
const express = require('express');
const { query } = require('../db');
const { exigeLogin } = require('../auth');
const router = express.Router();

const SIT = { B: 'Baixado', N: 'Em carteira', C: 'Cancelado', P: 'Prorrogado' };

// só cedente, e sempre com cedente_id no token
function exigeCedente(req, res, next) {
  if (!req.user || req.user.nivel !== 'cedente' || !req.user.cedente_id) {
    return res.status(403).json({ error: 'Acesso exclusivo do portal do cedente' });
  }
  req.cedenteId = req.user.cedente_id; next();
}

// GET /api/portal/resumo
router.get('/resumo', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const id = req.cedenteId;
    const p = (await query('select nome, nome_fantasia, cpf_cnpj from pessoa where id=$1', [id])).rows[0] || {};
    const r = (await query(
      `select count(distinct t.sacado_id)::int sacados,
              count(*) filter (where t.situacao in ('N','P'))::int titulos_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P')),0) valor_aberto
         from bordero b join titulo t on t.bordero_id=b.id where b.cedente_id=$1`, [id])).rows[0];
    res.json({ cedente: p, resumo: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/portal/sacados  -> sacados do cedente com o que está em aberto
router.get('/sacados', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const rows = (await query(
      `select s.id, s.nome, s.nome_fantasia, s.cpf_cnpj,
              count(*) filter (where t.situacao in ('N','P'))::int em_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P')),0) valor_aberto,
              count(*)::int total_titulos
         from bordero b
         join titulo t on t.bordero_id=b.id
         join pessoa s on s.id=t.sacado_id
        where b.cedente_id=$1
        group by s.id, s.nome, s.nome_fantasia, s.cpf_cnpj
        order by em_aberto desc, lower(s.nome)`, [req.cedenteId])).rows;
    res.json({ sacados: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/portal/titulos?sacado_id=&situacao=aberto|todos
router.get('/titulos', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const where = ['b.cedente_id=$1']; const p = [req.cedenteId];
    if (req.query.sacado_id) { p.push(Number(req.query.sacado_id)); where.push(`t.sacado_id=$${p.length}`); }
    if ((req.query.situacao || 'aberto') === 'aberto') where.push(`t.situacao in ('N','P')`);
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text venc, t.situacao,
              t.nosso_numero, td.descricao tipo, s.nome sacado
         from bordero b
         join titulo t on t.bordero_id=b.id
         join pessoa s on s.id=t.sacado_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where ${where.join(' and ')}
        order by t.dt_vencimento
        limit 500`, p)).rows.map(r => ({ ...r, situacao_label: SIT[r.situacao] || r.situacao }));
    res.json({ titulos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/portal/2via/:id -> 2ª via do boleto (só títulos do próprio cedente, em aberto e já com boleto)
router.get('/2via/:id', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const t = (await query(
      `select t.id, t.situacao, t.nosso_numero, t.boleto_dispensado
         from bordero b join titulo t on t.bordero_id=b.id where b.cedente_id=$1 and t.id=$2`,
      [req.cedenteId, Number(req.params.id)])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    if (!['N', 'P'].includes(t.situacao)) return res.status(400).json({ error: 'Este título não está mais em aberto.' });
    if (!t.nosso_numero || t.boleto_dispensado) {
      return res.status(400).json({ error: 'Este título não tem boleto emitido. Fale com a Negocial Factoring.' });
    }
    const r = await require('./cobranca').boletoDoTitulo(t.id);
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(r);
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
