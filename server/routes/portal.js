'use strict';
// Portal do Cedente: o cedente entra com CNPJ + senha e vê os títulos em aberto dele
// (SEUS TÍTULOS) e tira a 2ª via do boleto — atualizada com juros quando vencido.
// Tudo é escopado ao cedente_id do token; não expõe Negocial/NF (sigiloso).
const express = require('express');
const { query } = require('../db');
const { exigeLogin } = require('../auth');
const { ultimoUtilAntes, carregaFeriados } = require('../calc');
const router = express.Router();

const SIT = { B: 'Baixado', N: 'Em carteira', C: 'Cancelado', P: 'Prorrogado' };

// só cedente, e sempre com cedente_id no token
function exigeCedente(req, res, next) {
  if (!req.user || req.user.nivel !== 'cedente' || !req.user.cedente_id) {
    return res.status(403).json({ error: 'Acesso exclusivo do portal do cedente' });
  }
  req.cedenteId = req.user.cedente_id; next();
}

// Situações de cobrança que o cedente enxerga (as mesmas do INÍCIO): Em carteira, Acordo
// financeiro, Cheque reapresentado, Cheque devolvido e Retirado da Serasa. Irrecuperável,
// jurídico, cartório e negativado ficam de fora do portal.
async function condCobranca() {
  const ids = (await query(`select id from situacao_cobranca where nome in
    ('Em carteira','Acordo financeiro','Cheque reapresentado','Cheque devolvido','Retirado da Serasa')`)).rows
    .map(r => Number(r.id)).filter(Number.isInteger);
  return `coalesce(t.situacao_cobranca_id,1) in (${ids.length ? ids.join(',') : 1})`;
}
// hoje (America/Bahia) e o último dia útil antes de hoje: vencido = vencimento até esse dia
async function datasRef() {
  const hoje = (await query(`select current_date::text as d`)).rows[0].d;
  return { hoje, vencAte: ultimoUtilAntes(hoje, await carregaFeriados(query)) };
}

// GET /api/portal/resumo -> balões: em aberto (R$), nº de títulos, vencidos (R$ e nº)
router.get('/resumo', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const id = req.cedenteId;
    const p = (await query('select nome, nome_fantasia, cpf_cnpj from pessoa where id=$1', [id])).rows[0] || {};
    const { vencAte } = await datasRef();
    const r = (await query(
      `select count(*)::int titulos_aberto,
              coalesce(sum(coalesce(nullif(t.saldo_devedor,0), t.valor_titulo)),0) valor_aberto,
              count(*) filter (where t.dt_vencimento <= $2::date)::int vencidos,
              coalesce(sum(coalesce(nullif(t.saldo_devedor,0), t.valor_titulo)) filter (where t.dt_vencimento <= $2::date),0) valor_vencido
         from bordero b join titulo t on t.bordero_id=b.id
        where b.cedente_id=$1 and t.situacao in ('N','P') and ${await condCobranca()}`, [id, vencAte])).rows[0];
    res.json({ cedente: p, resumo: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/portal/titulos -> SEUS TÍTULOS: todos os títulos em aberto do cedente (vencidos,
// vencendo hoje e a vencer), do vencimento mais antigo ao mais novo. A busca por sacado é na tela.
router.get('/titulos', exigeLogin, exigeCedente, async (req, res) => {
  try {
    const { hoje, vencAte } = await datasRef();
    const rows = (await query(
      `select t.id, t.numero_doc, coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) valor_titulo,
              t.dt_vencimento::text venc, t.situacao, t.nosso_numero, coalesce(t.boleto_dispensado,false) boleto_dispensado,
              td.descricao tipo, s.nome sacado, s.nome_fantasia sacado_fantasia, s.cpf_cnpj sacado_doc
         from bordero b
         join titulo t on t.bordero_id=b.id
         left join pessoa s on s.id=t.sacado_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where b.cedente_id=$1 and t.situacao in ('N','P') and ${await condCobranca()}
        order by t.dt_vencimento, t.numero_doc, t.id
        limit 5000`, [req.cedenteId])).rows.map(r => ({
          ...r, situacao_label: SIT[r.situacao] || r.situacao,
          prazo: r.venc <= vencAte ? 'vencido' : (r.venc <= hoje ? 'hoje' : 'a_vencer')
        }));
    res.json({ titulos: rows, hoje });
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
    const r = await require('./cobranca').boletoDoTitulo(t.id, { atualizar: true });
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(r);
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
