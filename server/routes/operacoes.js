'use strict';
const express = require('express');
const { query } = require('../db');
const { calcTitulo } = require('../calc');
const router = express.Router();

// Rótulos de situação (ver memória cuper-codigos-valores)
const SIT_TITULO = { B: 'Baixado', N: 'Em carteira', C: 'Cancelado', P: 'Prorrogado' };
const SIT_BORDERO = { N: 'Normal', C: 'Cancelado', T: 'Transferido' };
const labelTitulo = (c) => SIT_TITULO[c] || c || '—';

// GET /api/operacoes/borderos  -> lista de borderôs com filtros
//   empresa (1|2), q (nome/cnpj do cedente), de, ate (AAAA-MM-DD), limit, offset
router.get('/borderos', async (req, res) => {
  try {
    const where = [];
    const p = [];
    const add = (cond, val) => { p.push(val); where.push(cond.replace('$?', '$' + p.length)); };

    if (req.query.empresa) add('b.empresa_id = $?', Number(req.query.empresa));
    if (req.query.de) add('b.dt_movimentacao >= $?', req.query.de);
    if (req.query.ate) add('b.dt_movimentacao <= $?', req.query.ate);
    if (req.query.q) {
      const like = '%' + String(req.query.q).trim() + '%';
      p.push(like); const i1 = p.length;
      p.push(like.replace(/\D/g, '')); const i2 = p.length;
      where.push(`(p.nome ilike $${i1} or regexp_replace(p.cpf_cnpj,'\\D','','g') like $${i2})`);
    }
    const wsql = where.length ? 'where ' + where.join(' and ') : '';

    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;

    const rows = (await query(
      `select b.id, b.numero, b.empresa_id, e.nome_fantasia as empresa,
              b.cedente_id, p.nome as cedente, b.valor_titulos, b.valor_liquido,
              b.situacao, b.dt_movimentacao, b.nota_fiscal,
              (select count(*) from titulo t where t.bordero_id = b.id) as qtd_titulos
         from bordero b
         join empresa e on e.id = b.empresa_id
         left join pessoa p on p.id = b.cedente_id
         ${wsql}
         order by b.dt_movimentacao desc nulls last, b.id desc
         limit ${limit} offset ${offset}`,
      p
    )).rows;

    const total = (await query(
      `select count(*)::int as n from bordero b left join pessoa p on p.id = b.cedente_id ${wsql}`,
      p
    )).rows[0].n;

    res.json({ total, limit, offset, borderos: rows });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/operacoes/borderos/:id -> borderô + títulos
router.get('/borderos/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(
      `select b.*, e.nome_fantasia as empresa, p.nome as cedente, p.cpf_cnpj as cedente_cpfcnpj,
              p.status as cedente_status, rc.descricao as cedente_restricao
         from bordero b join empresa e on e.id=b.empresa_id
         left join pessoa p on p.id=b.cedente_id
         left join restricao rc on rc.id = p.restricao_id where b.id=$1`, [id]
    )).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });

    const titulos = (await query(
      `select t.id, t.numero_doc, t.sacado_id, s.nome as sacado, td.descricao as tipo_doc,
              s.status as sacado_status, rs.descricao as sacado_restricao,
              t.valor_titulo, t.valor_liquido, t.valor_baixa, t.saldo_devedor,
              t.dt_vencimento, t.dt_baixa, t.situacao, t.era_coringa
         from titulo t
         left join pessoa s on s.id = t.sacado_id
         left join restricao rs on rs.id = s.restricao_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         where t.bordero_id = $1
         order by t.dt_vencimento nulls last, t.id`, [id]
    )).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));

    b.situacao_label = SIT_BORDERO[b.situacao] || b.situacao;
    res.json({ bordero: b, titulos });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/operacoes/resumo -> números para o topo do módulo
router.get('/resumo', async (req, res) => {
  try {
    const emp = req.query.empresa ? ' where empresa_id = ' + Number(req.query.empresa) : '';
    const r = (await query(
      `select count(*)::int as borderos,
              coalesce(sum(valor_titulos),0) as valor_titulos
         from bordero${emp}`
    )).rows[0];
    res.json(r);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/operacoes/cedentes?q= -> busca cedentes (nome/CNPJ) com as taxas, p/ simulador e lançamento
router.get('/cedentes', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ cedentes: [] });
    const like = '%' + q + '%';
    const digits = q.replace(/\D/g, '');
    const params = [like];
    let docCond = '';
    if (digits) { params.push('%' + digits + '%'); docCond = ` or regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') like $${params.length}`; }
    const rows = (await query(
      `select id, nome, cpf_cnpj,
              coalesce(taxa_fator,0)    as taxa_desagio,
              coalesce(taxa_comissao,0) as taxa_advalorem,
              status, inativo
         from pessoa
        where eh_cedente and (nome ilike $1${docCond})
        order by inativo asc, nome
        limit 20`,
      params
    )).rows;
    res.json({ cedentes: rows });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// ===== MODO ALTERAR (como na Cuper: borderô pronto permanece editável) =====

// Recalcula os totais do borderô a partir dos títulos não cancelados
async function recalcBordero(borderoId) {
  await query(
    `update bordero b set
        valor_titulos  = coalesce(t.vt,0),
        valor_f_compra = coalesce(t.vf,0),
        valor_comissao = coalesce(t.vc,0),
        valor_iof      = coalesce(t.vi,0),
        valor_despesa  = coalesce(t.vd,0),
        valor_liquido  = coalesce(t.vl,0)
       from (
         select bordero_id,
                sum(valor_titulo)    as vt, sum(valor_f_compra) as vf,
                sum(valor_comissao)  as vc, sum(valor_iof)      as vi,
                sum(valor_despesa)   as vd, sum(valor_liquido)  as vl
           from titulo where bordero_id = $1 and situacao <> 'C'
          group by bordero_id
       ) t
      where b.id = $1 and t.bordero_id = b.id`, [borderoId]
  );
  // se não sobrou nenhum título não-cancelado, zera os totais
  await query(
    `update bordero set valor_titulos=0,valor_f_compra=0,valor_comissao=0,valor_iof=0,valor_despesa=0,valor_liquido=0
      where id=$1 and not exists (select 1 from titulo where bordero_id=$1 and situacao<>'C')`, [borderoId]
  );
}

// PATCH /borderos/:id/empresa  -> transfere o borderô Negocial<->NF
router.patch('/borderos/:id/empresa', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const emp = Number(req.body.empresa_id);
    if (![1, 2].includes(emp)) return res.status(400).json({ error: 'empresa_id deve ser 1 (Negocial) ou 2 (NF)' });
    const r = (await query(
      `update bordero set empresa_id=$1::smallint,
         observacao = trim(coalesce(observacao,'') || ' [transferido para empresa ' || ($1::smallint)::text || ' em ' || to_char(now(),'DD/MM/YYYY') || ']')
        where id=$2 returning id, empresa_id`, [emp, id]
    )).rows[0];
    if (!r) return res.status(404).json({ error: 'Borderô não encontrado' });
    res.json({ ok: true, bordero: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /borderos/:id/faturar -> baixa a taxa / registra a NF emitida
router.patch('/borderos/:id/faturar', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const nf = req.body.nota_fiscal != null ? String(req.body.nota_fiscal).trim() : null;
    const dt = req.body.dt_faturamento || null;
    const r = (await query(
      `update bordero set nota_fiscal=$1, dt_faturamento=coalesce($2::date, dt_faturamento, current_date), pago=true
        where id=$3 returning id, nota_fiscal, dt_faturamento`, [nf, dt, id]
    )).rows[0];
    if (!r) return res.status(404).json({ error: 'Borderô não encontrado' });
    res.json({ ok: true, bordero: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/cancelar -> cancela um título e recalcula o borderô
router.post('/titulos/:id/cancelar', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(`update titulo set situacao='C' where id=$1 returning bordero_id`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    await recalcBordero(t.bordero_id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /titulos/:id -> corrige valor/vencimento/nº do documento e recalcula
router.patch('/titulos/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(
      `select t.*, b.dt_movimentacao::text as base_mov, b.perc_desagio, b.perc_comissao, b.perc_iof,
              t.dt_vencimento::text as venc_atual
         from titulo t join bordero b on b.id=t.bordero_id where t.id=$1`, [id]
    )).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });

    const numero = req.body.numero_doc != null ? String(req.body.numero_doc).trim() : t.numero_doc;
    const valor  = req.body.valor_titulo != null ? Number(req.body.valor_titulo) : Number(t.valor_titulo);
    const venc   = req.body.dt_vencimento || t.venc_atual || null;

    // recalcula com as taxas do borderô (como a Cuper ao editar)
    const base = t.base_mov || null; // 'AAAA-MM-DD'
    let dias = Number(t.qtd_dias) || 0;
    if (base && venc) dias = Math.round((new Date(venc + 'T00:00:00') - new Date(base + 'T00:00:00')) / 86400000);
    const c = calcTitulo(valor, dias, t.perc_desagio, t.perc_comissao, t.perc_iof || 1.88, 0.38, Number(t.valor_despesa) || 0);

    const r = (await query(
      `update titulo set numero_doc=$1, valor_titulo=$2, dt_vencimento=$3::date, qtd_dias=$4,
         valor_f_compra=$5, valor_comissao=$6, valor_iof=$7, valor_liquido=$8
        where id=$9
        returning id, numero_doc, valor_titulo, dt_vencimento, qtd_dias, valor_f_compra, valor_comissao, valor_iof, valor_liquido`,
      [numero, valor, venc, dias, c.fator, c.adval, c.iofTotal, c.liquido, id]
    )).rows[0];
    await recalcBordero(t.bordero_id);
    res.json({ ok: true, titulo: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
