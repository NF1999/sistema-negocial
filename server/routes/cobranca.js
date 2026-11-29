'use strict';
// Cobrança de vencidos: lista títulos vencidos em aberto (duplicatas e cheques devolvidos),
// agrupados por sacado, com contatos; dispara e-mail/WhatsApp (link) e registra log de envios.
const express = require('express');
const { query } = require('../db');
const { exigeLogin, exigeDiretoria } = require('../auth');
const router = express.Router();

const MODELO_CHAVE = 'cobranca_vencidos_modelo';

// modelo da mensagem (editável)
router.get('/modelo', exigeLogin, async (req, res) => {
  try {
    const r = (await query(`select valor from app_config where chave=$1`, [MODELO_CHAVE])).rows[0];
    res.json({ modelo: (r && r.valor) || '' });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
router.post('/modelo', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const modelo = String(req.body.modelo || '');
    await query(`insert into app_config(chave,valor) values ($1,$2)
                 on conflict (chave) do update set valor=excluded.valor`, [MODELO_CHAVE, modelo]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /vencidos -> títulos vencidos em aberto agrupados por sacado
//   filtros: empresa (1 Negocial / 2 NF), de, ate (venc), tipo (tipo_doc_id), sitcob (situacao_cobranca_id),
//            atraso (dias mínimos), q (nome sacado/cedente/nº doc)
router.get('/vencidos', exigeLogin, async (req, res) => {
  try {
    const empresa = Number(req.query.empresa) || 1; // padrão Negocial; nunca mistura as duas
    const emp = (await query(`select id, nome_fantasia, cnpj, oficial from empresa where id=$1`, [empresa])).rows[0];
    if (!emp) return res.status(400).json({ error: 'Empresa inválida' });

    const cond = [`t.situacao in ('N','P')`, `t.dt_vencimento < current_date`, `b.empresa_id = $1`];
    const params = [empresa];
    const add = (sql, val) => { params.push(val); cond.push(sql.replace('$$', '$' + params.length)); };
    if (req.query.de) add(`t.dt_vencimento >= $$::date`, String(req.query.de).slice(0, 10));
    if (req.query.ate) add(`t.dt_vencimento <= $$::date`, String(req.query.ate).slice(0, 10));
    if (req.query.tipo) add(`t.tipo_doc_id = $$`, Number(req.query.tipo));
    if (req.query.sitcob) add(`t.situacao_cobranca_id = $$`, Number(req.query.sitcob));
    if (req.query.atraso) add(`(current_date - t.dt_vencimento) >= $$`, Number(req.query.atraso));
    if (req.query.q) {
      const like = '%' + String(req.query.q).trim() + '%';
      params.push(like);
      cond.push(`(s.nome ilike $${params.length} or ced.nome ilike $${params.length} or t.numero_doc ilike $${params.length})`);
    }

    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.saldo_devedor,
              t.dt_vencimento::text as dt_vencimento,
              (current_date - t.dt_vencimento) as dias_atraso,
              td.descricao as tipo_doc, t.tipo_doc_id,
              sc.nome as sit_cobranca, t.situacao_cobranca_id,
              t.sacado_id, s.nome as sacado, s.email, s.celular, s.telefone,
              s.cpf_cnpj as sacado_doc, s.endereco as sacado_endereco,
              ced.nome as cedente, b.numero as bordero_numero
         from titulo t
         join bordero b on b.id = t.bordero_id
         left join pessoa s on s.id = t.sacado_id
         left join pessoa ced on ced.id = b.cedente_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
        where ${cond.join(' and ')}
        order by s.nome nulls last, t.dt_vencimento
        limit 4000`, params)).rows;

    // último contato por sacado (log)
    const contatos = (await query(
      `select sacado_id, max(dt_envio) as ultimo, string_agg(distinct canal, ',') as canais
         from cobranca_envio group by sacado_id`)).rows;
    const cMap = {};
    contatos.forEach(c => { cMap[c.sacado_id] = { ultimo: c.ultimo, canais: c.canais }; });

    const grupos = {};
    for (const t of rows) {
      const k = t.sacado_id || 0;
      if (!grupos[k]) grupos[k] = {
        sacado_id: t.sacado_id, nome: t.sacado || '(sem sacado)',
        email: t.email || '', celular: t.celular || '', telefone: t.telefone || '',
        sacado_doc: t.sacado_doc || '', endereco: t.sacado_endereco || '',
        contato: cMap[k] || null, total: 0, titulos: []
      };
      const saldo = Number(t.saldo_devedor != null ? t.saldo_devedor : t.valor_titulo) || 0;
      grupos[k].total += saldo;
      grupos[k].titulos.push({
        id: t.id, numero_doc: t.numero_doc, tipo_doc: t.tipo_doc, tipo_doc_id: t.tipo_doc_id,
        dt_vencimento: t.dt_vencimento, dias_atraso: t.dias_atraso, valor_titulo: saldo,
        sit_cobranca: t.sit_cobranca, cedente: t.cedente, bordero_numero: t.bordero_numero
      });
    }
    const sacados = Object.values(grupos).sort((a, b) => b.total - a.total);
    const modelo = ((await query(`select valor from app_config where chave=$1`, [MODELO_CHAVE])).rows[0] || {}).valor || '';
    const totalGeral = sacados.reduce((s, x) => s + x.total, 0);

    res.json({
      empresa: { id: emp.id, nome: emp.nome_fantasia, pix: emp.oficial ? (emp.cnpj || '') : '' },
      modelo, sacados,
      resumo: { sacados: sacados.length, titulos: rows.length, total: totalGeral, truncado: rows.length >= 4000 }
    });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /envios -> registra uma cobrança enviada (log)
router.post('/envios', exigeLogin, async (req, res) => {
  try {
    const sacadoId = Number(req.body.sacado_id);
    if (!sacadoId) return res.status(400).json({ error: 'Sacado inválido' });
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    const canal = ['email', 'whatsapp', 'ambos'].includes(req.body.canal) ? req.body.canal : 'ambos';
    const texto = String(req.body.texto || '').slice(0, 4000);
    await query(
      `insert into cobranca_envio (sacado_id, titulo_ids, canal, texto, criado_por)
       values ($1,$2,$3,$4,$5)`,
      [sacadoId, titIds, canal, texto, (req.user && req.user.nome) || null]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /envios?sacado_id= -> histórico de cobranças de um sacado
router.get('/envios', exigeLogin, async (req, res) => {
  try {
    const sacadoId = Number(req.query.sacado_id) || 0;
    const rows = (await query(
      `select id, sacado_id, canal, dt_envio, criado_por, array_length(titulo_ids,1) as qtd_titulos
         from cobranca_envio ${sacadoId ? 'where sacado_id=$1' : ''}
        order by dt_envio desc limit 200`, sacadoId ? [sacadoId] : [])).rows;
    res.json({ envios: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

module.exports = router;
