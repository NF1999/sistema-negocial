'use strict';
// Cobrança de vencidos: lista títulos vencidos em aberto (duplicatas e cheques devolvidos),
// agrupados por sacado, com contatos; dispara e-mail/WhatsApp (link) e registra log de envios.
const express = require('express');
const { query, pool } = require('../db');
const { condBusca } = require('../busca');
const { ultimoUtilAntes, carregaFeriados } = require('../calc');
const { exigeLogin, exigeDiretoria } = require('../auth');
const bb = require('../boleto_bradesco');
const { OCORRENCIAS, criarInstrucao } = require('../instrucoes');
const mail = require('./mail');
const { htmlsParaPdf } = require('../pdf_html');
const router = express.Router();

const MODELO_CHAVE = 'cobranca_vencidos_modelo';

// ---- Boletos / conta bancária (Bradesco) ----
async function contaBancaria(empresaId) {
  return (await query(`select * from banco_config where empresa_id=$1 and ativo order by id limit 1`, [empresaId])).rows[0] || null;
}
// conta pela qual o boleto foi emitido (pelo banco gravado no título) — persiste mesmo
// se o borderô for transferido de empresa (ex.: Negocial -> NF)
async function contaPorBanco(bancoId) {
  if (!bancoId) return null;
  return (await query(`select * from banco_config where banco=$1 and ativo order by id limit 1`, [bancoId])).rows[0] || null;
}
// monta os dados de um boleto a partir do título + conta
function dadosBoleto(cfg, t) {
  const nn = String(t.nosso_numero || '');
  const dv = nn ? bb.dvNossoNumero(cfg.carteira, nn) : '';
  const valor = Number(t.valor_boleto) || 0;
  const venc = String(t.dt_vencimento).slice(0, 10);
  const calc = nn ? bb.montaBoleto({ agencia: cfg.agencia, carteira: cfg.carteira, conta: cfg.conta }, nn, valor, venc) : null;
  return {
    titulo_id: t.id, numero_doc: t.numero_doc, valor, vencimento: venc, especie: cfg.especie || 'DM',
    nosso_numero: nn ? (bb.pad(cfg.carteira, 2) + '/' + nn + '-' + dv) : '',
    nosso_numero_raw: nn, nosso_numero_dv: dv,
    linha_digitavel: calc ? calc.linhaDigitavel : '', codigo_barras: calc ? calc.codigoBarras : '',
    pagador: { nome: t.sacado || '', doc: t.sacado_doc || '', endereco: t.sacado_endereco || '' },
    sacador: { nome: t.cedente || '', doc: t.cedente_doc || '' }
  };
}

// GET /boletos/conta?empresa= -> configuração bancária (p/ a tela de instruções bancárias)
router.get('/boletos/conta', exigeLogin, async (req, res) => {
  try {
    const cfg = await contaBancaria(Number(req.query.empresa) || 1);
    res.json({ conta: cfg });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/conta -> atualiza campos editáveis da conta (Diretoria)
router.post('/boletos/conta', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.body.id);
    if (!id) return res.status(400).json({ error: 'Conta inválida' });
    const campos = ['juros_mes', 'multa_pct', 'tolerancia_dias', 'local_pagamento', 'mensagem1', 'mensagem2', 'mensagem3', 'mensagem4', 'especie'];
    const sets = [], vals = [];
    campos.forEach(c => { if (req.body[c] !== undefined) { vals.push(req.body[c]); sets.push(`${c}=$${vals.length}`); } });
    if (!sets.length) return res.json({ ok: true });
    vals.push(id);
    await query(`update banco_config set ${sets.join(',')}, atualizado_em=now() where id=$${vals.length}`, vals);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /boletos/titulos -> títulos em aberto candidatos a boleto (filtros: empresa, de, ate, q, so_sem_boleto)
router.get('/boletos/titulos', exigeLogin, async (req, res) => {
  try {
    // A conta de boleto é sempre a Negocial (Bradesco); a NF não tem conta própria.
    // Mas a lista junta as DUAS empresas: duplicata lançada na NF também gera boleto,
    // emitido pela conta da Negocial. Só duplicata (tipo_doc 2) gera boleto.
    const cfg = await contaBancaria(1);
    // só títulos ativos na carteira: em aberto (N) ou prorrogado (P) e situação de cobrança "Em carteira"
    // (1) ou sem situação; exclui acordo, cheque devolvido, protesto, jurídico, negativado etc.
    const cond = [`t.situacao in ('N','P')`, `b.empresa_id in (1,2)`, `t.tipo_doc_id = 2`, `coalesce(t.situacao_cobranca_id,1) = 1`];
    const params = [];
    const add = (sql, val) => { params.push(val); cond.push(sql.replace('$$', '$' + params.length)); };
    if (req.query.de) add(`t.dt_vencimento >= $$::date`, String(req.query.de).slice(0, 10));
    if (req.query.ate) add(`t.dt_vencimento <= $$::date`, String(req.query.ate).slice(0, 10));
    if (req.query.so_sem_boleto === '1') cond.push(`(t.nosso_numero is null or t.nosso_numero='')`);
    if (req.query.so_com_boleto === '1') cond.push(`t.boleto_emitido_em is not null`);
    // dispensados ("não emitir pelo sistema"): só aparecem quando pedidos; nas demais listas, ficam de fora
    if (req.query.dispensados === '1') cond.push(`coalesce(t.boleto_dispensado,false) = true`);
    else cond.push(`coalesce(t.boleto_dispensado,false) = false`);
    if (req.query.q) {
      cond.push(condBusca(req.query.q, params, { nomes: ['s.nome', 'ced.nome'], docs: ['s.cpf_cnpj', 'ced.cpf_cnpj'], extras: ['t.numero_doc', 'b.numero::text'] }));
    }
    const rows = (await query(
      `select t.id, t.numero_doc, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              t.nosso_numero, coalesce(t.boleto_dispensado,false) as boleto_dispensado, td.descricao as tipo_doc,
              s.nome as sacado, s.cpf_cnpj as sacado_doc,
              ced.nome as cedente, ced.cpf_cnpj as cedente_doc, b.id as bordero_id, b.numero as bordero_numero,
              b.empresa_id, e.nome_fantasia as empresa
         from titulo t
         join bordero b on b.id=t.bordero_id
         join empresa e on e.id=b.empresa_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where ${cond.join(' and ')}
        order by b.dt_movimentacao desc nulls last, b.numero desc nulls last, b.id desc, t.dt_vencimento, t.id
        limit 2000`, params)).rows;
    res.json({ conta: cfg ? { banco: cfg.banco, carteira: cfg.carteira, agencia: cfg.agencia, conta: cfg.conta } : null, titulos: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/emitir { titulo_ids } -> aloca nosso número (se faltar) e devolve os dados dos boletos
router.post('/boletos/emitir', exigeLogin, async (req, res) => {
  const client = await pool.connect();
  try {
    // O boleto é sempre emitido pela conta da Negocial (empresa 1), mesmo para
    // duplicata lançada na NF (empresa 2), que não tem conta própria.
    const empresa = 1;
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!titIds.length) return res.status(400).json({ error: 'Selecione ao menos um título' });
    await client.query('begin');
    const cfg = (await client.query(`select * from banco_config where empresa_id=$1 and ativo order by id limit 1 for update`, [empresa])).rows[0];
    if (!cfg) { await client.query('rollback'); return res.status(400).json({ error: 'Esta empresa não tem conta bancária configurada para boletos.' }); }
    const out = [];
    for (const id of titIds) {
      const t = (await client.query(
        `select t.id, t.numero_doc, t.dt_vencimento::text as dt_vencimento, t.nosso_numero,
                coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
                s.nome as sacado, s.cpf_cnpj as sacado_doc, s.endereco as sacado_endereco,
                ced.nome as cedente, ced.cpf_cnpj as cedente_doc
           from titulo t join bordero b on b.id=t.bordero_id
           left join pessoa s on s.id=t.sacado_id
           left join pessoa ced on ced.id=b.cedente_id
          where t.id=$1 and b.empresa_id in (1,2)`, [id])).rows[0];
      if (!t) continue;
      if (!t.nosso_numero) {
        const seq = (await client.query(`update banco_config set nosso_numero_seq = nosso_numero_seq + 1 where id=$1 returning nosso_numero_seq`, [cfg.id])).rows[0].nosso_numero_seq;
        const nn = bb.pad(seq, 11);
        await client.query(`update titulo set nosso_numero=$1, banco_id=$2, agencia_id=$3 where id=$4`, [nn, cfg.banco, cfg.agencia, id]);
        t.nosso_numero = nn;
      }
      // marca que o boleto foi emitido por este sistema (base da 2ª via)
      await client.query(`update titulo set boleto_emitido_em=coalesce(boleto_emitido_em, now()), boleto_dispensado=false, boleto_dispensado_em=null where id=$1`, [id]);
      out.push(dadosBoleto(cfg, t));
    }
    await client.query('commit');
    res.json({ ok: true, boletos: out, conta: contaPub(cfg) });
  } catch (e) { await client.query('rollback'); res.status(500).json({ error: String(e.message || e) }); }
  finally { client.release(); }
});

// POST /boletos/dispensar { titulo_ids } -> marca "não emitir pelo sistema" (tira da lista de emissão)
router.post('/boletos/dispensar', exigeLogin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um título' });
    const r = await query(`update titulo set boleto_dispensado=true, boleto_dispensado_em=now()
                             where id = any($1::bigint[]) and coalesce(boleto_emitido_em,null) is null returning id`, [ids]);
    res.json({ ok: true, dispensados: r.rows.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/estornar-dispensa { titulo_ids } -> desfaz a dispensa; o título volta para a lista
router.post('/boletos/estornar-dispensa', exigeLogin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um título' });
    const r = await query(`update titulo set boleto_dispensado=false, boleto_dispensado_em=null
                             where id = any($1::bigint[]) returning id`, [ids]);
    res.json({ ok: true, estornados: r.rows.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/anular { titulo_ids } -> cancela o boleto JÁ EMITIDO: zera o nosso número e devolve
// o título à lista de emissão. Só quando ainda NÃO foi enviado ao banco em remessa; se já foi, orienta
// a enviar uma baixa pelo CNAB (o cancelamento precisa chegar ao banco).
router.post('/boletos/anular', exigeLogin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um título' });
    const emRemessa = (await query(
      `select numero_doc, id from titulo
         where id = any($1::bigint[]) and nosso_numero is not null and nosso_numero <> ''
           and coalesce(cobranca_remessa, false) = true`, [ids])).rows;
    if (emRemessa.length) return res.status(400).json({
      error: 'Boleto já enviado ao banco em remessa (título ' + emRemessa.map(t => t.numero_doc || t.id).join(', ') +
             '). Para cancelar, envie uma instrução de baixa pelo CNAB em Remessa/Retorno.' });
    const r = await query(
      `update titulo set nosso_numero = null, banco_id = null, agencia_id = null, boleto_emitido_em = null
         where id = any($1::bigint[]) and nosso_numero is not null and nosso_numero <> ''
           and coalesce(cobranca_remessa, false) = false
         returning id`, [ids]);
    res.json({ ok: true, anulados: r.rows.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// dados do boleto de um título (usado pela 2ª via interna e pelo Portal do Cedente)
// 2ª via ATUALIZADA de boleto vencido (pedido do Leo, 10/12): usa a mesma mora diária gravada
// na remessa (valor × juros_mes% ÷ 30, arredondada a centavos — a do texto "10% ao mês"),
// vezes os dias corridos desde o vencimento original, mais a multa (se houver). O boleto sai com
// vencimento = hoje e valor = valor + encargos; mesmo nosso número (o registro no banco não muda,
// o banco recebedor calcula os encargos pelo que foi registrado e o valor bate).
// Vencido = vencimento até o último dia útil antes de hoje (fim de semana/feriado prorroga).
function atualizaVencido(bol, cfg, hoje, vencAte) {
  const venc = String(bol.vencimento).slice(0, 10);
  if (!(venc <= vencAte)) return bol;
  const valor = Number(bol.valor) || 0;
  const moraDia = Math.round(valor * Number(cfg.juros_mes || 0) / 100 / 30 * 100) / 100;
  const dias = Math.round((new Date(hoje + 'T00:00:00Z') - new Date(venc + 'T00:00:00Z')) / 86400000);
  const mora = Math.round(moraDia * dias * 100) / 100;
  const multa = Math.round(valor * Number(cfg.multa_pct || 0)) / 100;
  const total = Math.round((valor + mora + multa) * 100) / 100;
  const calc = bb.montaBoleto({ agencia: cfg.agencia, carteira: cfg.carteira, conta: cfg.conta }, bol.nosso_numero_raw, total, hoje);
  return Object.assign({}, bol, {
    atualizado: true, vencimento_original: venc, vencimento: hoje, dias_atraso: dias,
    juros_mes: Number(cfg.juros_mes || 0), mora_dia: moraDia, mora, multa, valor_cobrado: total,
    linha_digitavel: calc.linhaDigitavel, codigo_barras: calc.codigoBarras
  });
}

async function boletoDoTitulo(tituloId, opts) {
    const t = (await query(
      `select t.id, t.numero_doc, t.dt_vencimento::text as dt_vencimento, t.nosso_numero, t.banco_id,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              b.empresa_id, s.nome as sacado, s.cpf_cnpj as sacado_doc, s.endereco as sacado_endereco,
              ced.nome as cedente, ced.cpf_cnpj as cedente_doc
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
        where t.id=$1`, [Number(tituloId)])).rows[0];
    if (!t) return { status: 404, error: 'Título não encontrado' };
    // usa a conta pela qual o boleto foi emitido (banco gravado no título); persiste após transferir empresa
    const cfg = (await contaPorBanco(t.banco_id)) || (await contaBancaria(1));
    if (!cfg) return { status: 400, error: 'Sem conta bancária configurada' };
    if (!t.nosso_numero) return { status: 400, error: 'Título ainda sem boleto emitido' };
    let boleto = dadosBoleto(cfg, t);
    if (opts && opts.atualizar) {
      const hoje = (await query(`select current_date::text as d`)).rows[0].d;
      boleto = atualizaVencido(boleto, cfg, hoje, ultimoUtilAntes(hoje, await carregaFeriados(query)));
    }
    return { boleto, conta: contaPub(cfg) };
}

// GET /boletos/:id/dados -> dados completos para renderizar/2ª via (precisa já ter nosso número)
router.get('/boletos/:id/dados', exigeLogin, async (req, res) => {
  try {
    const r = await boletoDoTitulo(req.params.id, { atualizar: req.query.atualizar === '1' });
    if (r.error) return res.status(r.status).json({ error: r.error });
    res.json(r);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ---- Remessa CNAB 400 (Bradesco) ----
const cnab = require('../cnab_bradesco');

// CEP do sacado: usa o campo estruturado; se vazio, tenta extrair do texto livre de endereço.
function cepDoSacado(t) {
  let c = String(t.sacado_cep || '').replace(/\D/g, '');
  if (c.length !== 8) { const m = String(t.sacado_endereco || '').match(/(\d{5})-?(\d{3})/); if (m) c = m[1] + m[2]; }
  return c.length === 8 ? c : '';
}
function cepPartes(t) { const c = cepDoSacado(t); return c ? { pref: c.slice(0, 5), suf: c.slice(5) } : { pref: '', suf: '' }; }

// GET /boletos/remessa/previa -> títulos com boleto emitido, ainda não enviados em remessa
router.get('/boletos/remessa/previa', exigeLogin, async (req, res) => {
  try {
    const cfg = await contaBancaria(1);
    if (!cfg) return res.status(400).json({ error: 'Sem conta bancária configurada' });
    const rows = (await query(
      `select t.id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              s.nome as sacado, s.cpf_cnpj as sacado_doc, s.cep as sacado_cep, s.endereco as sacado_endereco,
              b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa
         from titulo t join bordero b on b.id=t.bordero_id
         join empresa e on e.id=b.empresa_id
         left join pessoa s on s.id=t.sacado_id
        where t.tipo_doc_id=2 and t.situacao in ('N','P')
          and t.nosso_numero is not null and t.nosso_numero<>''
          and t.banco_id=$1 and coalesce(t.cobranca_remessa,false)=false and coalesce(t.situacao_cobranca_id,1)=1
          and coalesce(t.remessa_dispensada,false)=false
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id
        limit 2000`, [cfg.banco])).rows;
    // boletos retirados do envio (não vão na remessa até o Retomar)
    const retirados = (await query(
      `select t.id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              s.nome as sacado, b.numero as bordero_numero
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
        where t.tipo_doc_id=2 and t.situacao in ('N','P')
          and t.nosso_numero is not null and t.nosso_numero<>''
          and t.banco_id=$1 and coalesce(t.cobranca_remessa,false)=false
          and coalesce(t.remessa_dispensada,false)=true
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id
        limit 2000`, [cfg.banco])).rows;
    // o Bradesco rejeita registro sem CEP válido do pagador -> separa os pendentes
    const prontos = [], semCep = [];
    rows.forEach(t => { const o = { ...t, cep: cepDoSacado(t) }; delete o.sacado_endereco; (o.cep ? prontos : semCep).push(o); });
    const total = prontos.reduce((s, t) => s + Number(t.valor_boleto || 0), 0);
    // instruções pendentes (baixa, prorrogação, abatimento, protesto...) a enviar junto
    const instrucoes = (await query(
      `select i.id, i.ocorrencia, i.descricao, i.nova_data::text as nova_data, i.valor, i.origem,
              t.id as titulo_id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0),t.valor_titulo) as valor_titulo,
              s.nome as sacado, b.numero as bordero_numero
         from instrucao_bancaria i
         join titulo t on t.id=i.titulo_id
         join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
        where i.status='P' and t.banco_id=$1
        order by i.id limit 2000`, [cfg.banco])).rows;
    res.json({ titulos: prontos, sem_cep: semCep, total, instrucoes, retirados, proxima_sequencia: Number(cfg.remessa_seq) + 1 });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/remessa/retirar { titulo_ids } -> tira o(s) boleto(s) da lista de remessa
// (não envia ao banco), sem anular. Só boletos emitidos ainda não enviados em remessa.
router.post('/boletos/remessa/retirar', exigeLogin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um boleto' });
    const r = await query(
      `update titulo set remessa_dispensada=true, remessa_dispensada_em=now()
         where id = any($1::bigint[]) and nosso_numero is not null and nosso_numero <> ''
           and coalesce(cobranca_remessa,false)=false
         returning id`, [ids]);
    res.json({ ok: true, retirados: r.rows.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/remessa/retomar { titulo_ids } -> devolve o(s) boleto(s) à lista de remessa
router.post('/boletos/remessa/retomar', exigeLogin, async (req, res) => {
  try {
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!ids.length) return res.status(400).json({ error: 'Selecione ao menos um boleto' });
    const r = await query(
      `update titulo set remessa_dispensada=false, remessa_dispensada_em=null
         where id = any($1::bigint[]) returning id`, [ids]);
    res.json({ ok: true, retomados: r.rows.length });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/remessa/gerar { titulo_ids? } -> gera o arquivo .REM, marca títulos e grava log
router.post('/boletos/remessa/gerar', exigeLogin, async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('begin');
    const cfg = (await client.query(`select * from banco_config where empresa_id=1 and ativo order by id limit 1 for update`)).rows[0];
    if (!cfg) { await client.query('rollback'); return res.status(400).json({ error: 'Sem conta bancária configurada' }); }
    const ids = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : null;
    const params = [cfg.banco];
    let filtroIds = '';
    if (ids && ids.length) { params.push(ids); filtroIds = ` and t.id = any($${params.length}::bigint[])`; }
    const todos = (await client.query(
      `select t.id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              t.dt_digitacao::text as dt_emissao,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              s.nome as sacado, s.cpf_cnpj as sacado_doc, s.cep as sacado_cep, s.endereco as sacado_endereco,
              ced.nome as cedente, ced.cpf_cnpj as cedente_doc
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
        where t.tipo_doc_id=2 and t.situacao in ('N','P')
          and t.nosso_numero is not null and t.nosso_numero<>''
          and t.banco_id=$1 and coalesce(t.cobranca_remessa,false)=false and coalesce(t.situacao_cobranca_id,1)=1
          and coalesce(t.remessa_dispensada,false)=false${filtroIds}
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id`, params)).rows;
    // só entram na remessa os títulos com CEP válido do pagador (exigência do banco)
    const rows = todos.filter(t => cepDoSacado(t));
    const semCep = todos.length - rows.length;

    // instruções pendentes a enviar (baixa, prorrogação, abatimento, protesto...)
    const instrIds = Array.isArray(req.body.instrucao_ids) ? req.body.instrucao_ids.map(Number).filter(Boolean) : null;
    const ip = [cfg.banco]; let filtroInstr = '';
    if (instrIds && instrIds.length) { ip.push(instrIds); filtroInstr = ` and i.id = any($${ip.length}::bigint[])`; }
    // instrIds === null (campo ausente) = todas pendentes; [] (vazio) = nenhuma
    const instrucoes = (instrIds && !instrIds.length) ? [] : (await client.query(
      `select i.id as instr_id, i.ocorrencia, i.nova_data::text as nova_data, i.valor as valor_abatimento,
              t.id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              t.dt_digitacao::text as dt_emissao,
              coalesce(nullif(t.saldo_devedor,0),t.valor_titulo) as valor_boleto,
              s.nome as sacado, s.cpf_cnpj as sacado_doc, s.cep as sacado_cep, s.endereco as sacado_endereco,
              ced.nome as cedente, ced.cpf_cnpj as cedente_doc
         from instrucao_bancaria i
         join titulo t on t.id=i.titulo_id
         join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
        where i.status='P' and t.banco_id=$1${filtroInstr}
        order by i.id`, ip)).rows;

    if (!rows.length && !instrucoes.length) {
      await client.query('rollback');
      return res.status(400).json({ error: semCep
        ? ('Nenhum título com CEP do pagador. ' + semCep + ' título(s) sem CEP — preencha o CEP no cadastro do sacado (botão Receita) antes de gerar a remessa.')
        : 'Nada pendente para a remessa (sem títulos novos nem instruções).' });
    }

    const seq = Number(cfg.remessa_seq) + 1;
    const hoje = new Date();
    const entradas = rows.map(t => {
      const cep = cepPartes(t);
      return { ...t, sacado_cep_pref: cep.pref, sacado_cep_suf: cep.suf };
    });
    const instrRecs = instrucoes.map(i => {
      const cep = cepPartes(i);
      return { ...i, sacado_cep_pref: cep.pref, sacado_cep_suf: cep.suf }; // ocorrencia/nova_data/valor_abatimento já vêm no objeto
    });
    const titulos = entradas.concat(instrRecs);
    const conteudo = cnab.gerarRemessa(cfg, titulos, hoje, seq);

    const p = n => String(n).padStart(2, '0');
    const nomeArq = 'CB' + p(hoje.getDate()) + p(hoje.getMonth() + 1) + String(seq).slice(-2) + '.REM';
    const titIds = rows.map(t => Number(t.id));
    const total = rows.reduce((s, t) => s + Number(t.valor_boleto || 0), 0);

    const instrIdsSent = instrucoes.map(i => Number(i.instr_id));
    await client.query(`update banco_config set remessa_seq=$1, atualizado_em=now() where id=$2`, [seq, cfg.id]);
    if (titIds.length) await client.query(`update titulo set cobranca_remessa=true where id = any($1::bigint[])`, [titIds]);
    const rem = (await client.query(
      `insert into cnab_remessa(banco_config_id, sequencia, arquivo_nome, qtd_titulos, valor_total, titulo_ids, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7) returning id`,
      [cfg.id, seq, nomeArq, titIds.length, total, titIds, (req.user && req.user.nome) || null])).rows[0];
    if (instrIdsSent.length) await client.query(
      `update instrucao_bancaria set status='E', remessa_id=$1, dt_envio=now() where id = any($2::bigint[])`,
      [rem.id, instrIdsSent]);
    await client.query('commit');

    res.json({ ok: true, arquivo_nome: nomeArq, sequencia: seq, qtd: titIds.length, instrucoes: instrIdsSent.length, total, sem_cep: semCep, conteudo });
  } catch (e) { await client.query('rollback'); res.status(500).json({ error: String(e.message || e) }); }
  finally { client.release(); }
});

// GET /boletos/remessa/historico -> últimas remessas geradas
router.get('/boletos/remessa/historico', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select id, sequencia, arquivo_nome, qtd_titulos, valor_total, criado_por, criado_em::text as criado_em
         from cnab_remessa order by id desc limit 50`)).rows;
    res.json({ remessas: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ---- Retorno CNAB 400 (Bradesco): lê o arquivo do banco e dá baixa automática ----
const cnabRet = require('../cnab_retorno');
const { recalcBordero, recalcTituloBaixas } = require('./operacoes');

// casa cada registro do retorno com o título pelo nosso número (banco 237)
async function casaTitulos(registros, exec) {
  const run = exec || query;
  const nums = [...new Set(registros.map(r => r.nosso_numero).filter(x => x && x !== '0'))];
  if (!nums.length) return {};
  const rows = (await run(
    `select t.id, t.nosso_numero, t.situacao, t.valor_titulo, t.bordero_id, t.sacado_id, t.numero_doc,
            coalesce(t.saldo_devedor, t.valor_titulo) as saldo, b.empresa_id, b.cedente_id,
            s.nome as sacado, b.numero as bordero_numero,
            (select json_agg(json_build_object('dt', x.dt_baixa::text, 'valor', x.valor)) from baixa_titulo x
              where x.titulo_id=t.id and x.origem='retorno' and x.estornado=false) as pagos_retorno
       from titulo t left join pessoa s on s.id=t.sacado_id left join bordero b on b.id=t.bordero_id
      where t.banco_id='237' and t.nosso_numero is not null and t.nosso_numero<>''
        and t.nosso_numero::bigint = any($1::bigint[])`, [nums])).rows;
  const map = {};
  rows.forEach(t => { map[String(Number(t.nosso_numero))] = t; });
  return map;
}
const cent = (v) => Math.round((Number(v) || 0) * 100) / 100;
// pago a menor: quanto faltou do principal. O valor pago do Bradesco é o total recebido (juros dentro);
// desconto/abatimento concedido não é falta.
function faltaDoBoleto(r, t) {
  const pago = r.valor_pago || r.valor_titulo || 0;
  const falta = cent(Number(t.saldo) - Math.max(r.desconto || 0, r.abatimento || 0) - (pago - (r.juros_mora || 0)));
  return falta > 0.005 ? Math.min(falta, cent(t.saldo)) : 0;
}
// este mesmo pagamento já entrou como baixa parcial (o título segue em aberto): não lança de novo
function jaLancado(r, t) {
  const dt = r.dt_credito || r.dt_ocorrencia; const pago = r.valor_pago || r.valor_titulo || 0;
  return (t.pagos_retorno || []).some(p => p.dt === dt && Math.abs(Number(p.valor) - pago) < 0.005);
}
function classifica(registros, map) {
  const itens = registros.map(r => {
    const t = map[String(Number(r.nosso_numero))] || null;
    let acao = 'informar', obs = r.ocorrencia_nome;
    if (!t) { acao = 'nao_encontrado'; }
    else if (r.is_liquidacao) { acao = (t.situacao === 'B' || jaLancado(r, t)) ? 'ja_baixado' : 'liquidar'; }
    else if (r.is_baixa) { acao = (t.situacao === 'B') ? 'ja_baixado' : 'baixar'; }
    else if (r.is_rejeicao) { acao = 'rejeitado'; }
    return {
      nosso_numero: r.nosso_numero, ocorrencia: r.ocorrencia, ocorrencia_nome: r.ocorrencia_nome,
      numero_doc: r.numero_doc, dt_ocorrencia: r.dt_ocorrencia, dt_credito: r.dt_credito,
      valor_titulo: r.valor_titulo, valor_pago: r.valor_pago, juros_mora: r.juros_mora,
      desconto: r.desconto, abatimento: r.abatimento, tarifa: r.tarifa,
      titulo_id: t ? t.id : null, sacado: t ? t.sacado : null, bordero_numero: t ? t.bordero_numero : null,
      situacao_atual: t ? t.situacao : null, acao, obs,
      falta: acao === 'liquidar' ? faltaDoBoleto(r, t) : 0
    };
  });
  const resumo = {
    total: itens.length,
    liquidar: itens.filter(i => i.acao === 'liquidar').length,
    baixar: itens.filter(i => i.acao === 'baixar').length,
    ja_baixado: itens.filter(i => i.acao === 'ja_baixado').length,
    rejeitado: itens.filter(i => i.acao === 'rejeitado').length,
    nao_encontrado: itens.filter(i => i.acao === 'nao_encontrado').length,
    informar: itens.filter(i => i.acao === 'informar').length,
    a_menor: itens.filter(i => i.falta > 0).length,
    valor_liquidar: itens.filter(i => i.acao === 'liquidar').reduce((s, i) => s + (i.valor_pago || i.valor_titulo || 0), 0)
  };
  return { itens, resumo };
}

// POST /boletos/retorno/previa  (corpo: texto do arquivo) -> parse + prévia, SEM gravar
router.post('/boletos/retorno/previa', exigeLogin, express.text({ type: () => true, limit: '12mb' }), async (req, res) => {
  try {
    const conteudo = String(req.body || '');
    if (!conteudo.trim()) return res.status(400).json({ error: 'Envie o arquivo de retorno.' });
    const parsed = cnabRet.parseRetorno(conteudo);
    const map = await casaTitulos(parsed.registros);
    const { itens, resumo } = classifica(parsed.registros, map);
    res.json({ header: parsed.header, trailer: parsed.trailer, resumo, itens });
  } catch (e) { res.status(400).json({ error: String(e.message || e) }); }
});

// ?menor=<titulo>:P,<titulo>:S -> boleto pago a menor: P = pendência da diferença, S = baixa parcial (saldo em aberto)
// POST /boletos/retorno/aplicar  (corpo: texto do arquivo) -> dá baixa nos liquidados/baixados
router.post('/boletos/retorno/aplicar', exigeLogin, express.text({ type: () => true, limit: '12mb' }), async (req, res) => {
  const client = await pool.connect();
  try {
    const conteudo = String(req.body || '');
    if (!conteudo.trim()) return res.status(400).json({ error: 'Envie o arquivo de retorno.' });
    const parsed = cnabRet.parseRetorno(conteudo);
    await client.query('begin');
    const map = await casaTitulos(parsed.registros, client.query.bind(client));
    const { itens, resumo } = classifica(parsed.registros, map);
    const escolha = {};
    String(req.query.menor || '').split(',').forEach(x => { const m = /^(\d+):([PS])$/.exec(x); if (m) escolha[m[1]] = m[2]; });
    if (itens.some(i => i.falta > 0 && !escolha[i.titulo_id])) {
      throw new Error('Há boleto pago a menor: escolha entre pendência e baixa parcial antes de confirmar.');
    }
    const quem = (req.user && req.user.nome) || null;
    const borderos = new Set();
    let liquidados = 0, baixados = 0;
    for (const i of itens) {
      if (i.falta > 0) {
        const t = map[String(Number(i.nosso_numero))];
        const pend = escolha[i.titulo_id] === 'P';
        if (pend && (!t.cedente_id || !t.empresa_id)) throw new Error('Título ' + (t.numero_doc || t.id) + ' sem borderô/cedente: não dá para gerar pendência.');
        const bx = (await client.query(
          `insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, principal, pagante, tipo, origem, criado_por)
           values ($1, coalesce($2::date,current_date), $3, $4, $5, 'sacado', $6, 'retorno', $7) returning id, dt_baixa::text as dt`,
          [t.id, i.dt_credito || i.dt_ocorrencia || null, i.valor_pago || i.valor_titulo || 0, i.juros_mora || 0,
           pend ? cent(t.saldo) : cent(t.saldo - i.falta), pend ? 'total' : 'parcial', quem])).rows[0];
        if (pend) {
          await client.query(
            `insert into pendencia (empresa_id, cedente_id, sacado_id, bordero_id, titulo_id, sentido, tipo, motivo, valor, criado_por, dt_vencimento, baixa_titulo_id)
             values ($1,$2,$3,$4,$5,'C','D',$6,$7,$8,$9::date,$10)`,
            [t.empresa_id, t.cedente_id, t.sacado_id || null, t.bordero_id, t.id, 'DIFERENÇA NA LIQUIDAÇÃO DO TÍTULO ' + (t.numero_doc || t.id),
             i.falta, (req.user && req.user.id) || null, bx.dt, bx.id]);
        }
        await recalcTituloBaixas(client, t.id);
        if (pend) await client.query(`update titulo set cobranca_retorno=true where id=$1`, [t.id]);
        i.escolha = escolha[i.titulo_id];
        if (t.bordero_id) borderos.add(t.bordero_id);
        liquidados++;
        continue;
      }
      if (i.acao === 'liquidar' || i.acao === 'baixar') {
        const dt = i.dt_credito || i.dt_ocorrencia || null;
        const valor = i.acao === 'liquidar' ? (i.valor_pago || i.valor_titulo || 0) : (i.valor_titulo || 0);
        const juros = i.acao === 'liquidar' ? (i.juros_mora || 0) : 0;
        // pagamento pelo boleto entra no histórico de baixas (comprovante, estorno e aba Liquidações da Integração
        // contábil). Baixa do banco sem pagamento (09/10) não é recebimento: não entra.
        if (i.acao === 'liquidar') {
          await client.query(
            `insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, principal, pagante, tipo, origem, criado_por)
             select id, coalesce($2::date,current_date), $3, $4, coalesce(saldo_devedor, valor_titulo), 'sacado', 'total', 'retorno', $5
               from titulo where id=$1`,
            [i.titulo_id, dt, valor, juros, (req.user && req.user.nome) || null]);
        }
        await client.query(
          `update titulo set sit_ant_baixa=case when situacao in ('N','P') then situacao else sit_ant_baixa end,
             situacao='B', dt_baixa=coalesce($1::date,current_date), valor_baixa=$2,
             juros_boleto=$3, saldo_devedor=0, baixa_pagante='sacado', cobranca_retorno=true where id=$4`,
          [dt, valor, juros, i.titulo_id]);
        const bid = (map[String(Number(i.nosso_numero))] || {}).bordero_id;
        if (bid) borderos.add(bid);
        if (i.acao === 'liquidar') liquidados++; else baixados++;
      } else if (i.acao === 'rejeitado' && i.titulo_id) {
        // registro recusado pelo banco -> libera para reenviar na próxima remessa
        await client.query(`update titulo set cobranca_remessa=false where id=$1`, [i.titulo_id]);
      }
    }
    for (const b of borderos) await recalcBordero(Number(b), client.query.bind(client));
    await client.query(
      `insert into cnab_retorno(arquivo_nome, qtd_registros, qtd_liquidados, qtd_baixados, qtd_nao_encontrados, valor_liquidado, detalhe, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [req.query.nome || null, resumo.total, liquidados, baixados, resumo.nao_encontrado,
       resumo.valor_liquidar, JSON.stringify(resumo), (req.user && req.user.nome) || null]);
    await client.query('commit');
    res.json({ ok: true, resumo: { ...resumo, liquidados, baixados }, itens });
  } catch (e) { await client.query('rollback'); res.status(400).json({ error: String(e.message || e) }); }
  finally { client.release(); }
});

// GET /boletos/retorno/historico
router.get('/boletos/retorno/historico', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select id, arquivo_nome, qtd_registros, qtd_liquidados, qtd_baixados, qtd_nao_encontrados,
              valor_liquidado, criado_por, criado_em::text as criado_em
         from cnab_retorno order by id desc limit 50`)).rows;
    res.json({ retornos: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

function contaPub(cfg) {
  return {
    banco: cfg.banco, nome_banco: cfg.nome_banco, agencia: cfg.agencia, agencia_dv: cfg.agencia_dv,
    conta: cfg.conta, conta_dv: cfg.conta_dv, cedente: cfg.cedente, carteira: cfg.carteira,
    especie: cfg.especie, juros_mes: cfg.juros_mes, multa_pct: cfg.multa_pct,
    local_pagamento: cfg.local_pagamento,
    mensagens: [cfg.mensagem1, cfg.mensagem2, cfg.mensagem3, cfg.mensagem4].filter(Boolean),
    beneficiario: { nome: 'NEGOCIAL FACTORING LTDA', cnpj: '03.391.803/0001-02' }
  };
}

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
    const chave = req.body.alvo === 'cedente' ? 'cobranca_cedentes_modelo' : MODELO_CHAVE;
    await query(`insert into app_config(chave,valor) values ($1,$2)
                 on conflict (chave) do update set valor=excluded.valor`, [chave, modelo]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /vencidos -> títulos vencidos em aberto agrupados por sacado
//   filtros: empresa (1 Negocial / 2 NF), de, ate (venc), tipo (tipo_doc_id), sitcob (situacao_cobranca_id),
//            atraso (dias mínimos), q (nome sacado/cedente/nº doc)
router.get('/vencidos', exigeLogin, async (req, res) => {
  try {
    // alvo: 'cedente' agrupa por cedente (relação dos sacados vencidos); senão por sacado
    const alvo = req.query.alvo === 'cedente' ? 'cedente' : 'sacado';
    // esta tela junta as duas empresas (Negocial + NF) por decisão do Leo — um único aviso
    const empresa = (req.query.empresa === '1' || req.query.empresa === '2') ? Number(req.query.empresa) : null;
    // situação do título (ciclo): ativos = N+P (padrão), N, P
    const ciclo = req.query.ciclo === 'N' ? 'N' : (req.query.ciclo === 'P' ? 'P' : 'ativos');

    // vencido = vencimento até o último dia útil antes de hoje (vencimento em fim de semana/feriado
    // só vence depois do próximo dia útil; feriados fixos + móveis + UTILITÁRIOS > Feriados)
    const hojeS = (await query(`select current_date::text as d`)).rows[0].d;
    const vencAte = ultimoUtilAntes(hojeS, await carregaFeriados(query));
    const cond = [`t.dt_vencimento <= '${vencAte}'::date`];
    cond.push(ciclo === 'ativos' ? `t.situacao in ('N','P')` : `t.situacao = '${ciclo}'`);
    const params = [];
    const add = (sql, val) => { params.push(val); cond.push(sql.replace('$$', '$' + params.length)); };
    if (empresa) add(`b.empresa_id = $$`, empresa);
    if (alvo === 'cedente') cond.push(`ced.eh_cedente = true`);
    if (req.query.de) add(`t.dt_vencimento >= $$::date`, String(req.query.de).slice(0, 10));
    if (req.query.ate) add(`t.dt_vencimento <= $$::date`, String(req.query.ate).slice(0, 10));
    if (req.query.tipo) add(`t.tipo_doc_id = $$`, Number(req.query.tipo));
    if (req.query.sitcob) add(`t.situacao_cobranca_id = $$`, Number(req.query.sitcob));
    if (req.query.atraso) add(`(current_date - t.dt_vencimento) >= $$`, Number(req.query.atraso));
    if (req.query.q) {
      cond.push(condBusca(req.query.q, params, { nomes: ['s.nome', 'ced.nome'], docs: ['s.cpf_cnpj', 'ced.cpf_cnpj'], extras: ['t.numero_doc'] }));
    }

    // se passar do limite, corta os vencidos MAIS ANTIGOS (antes cortava por ordem alfabética
    // do cedente/sacado e sumiam os do fim do alfabeto, ex.: UNI)
    const LIMITE = 8000;
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.saldo_devedor, coalesce(t.valor_baixa,0) as valor_baixa,
              t.dt_vencimento::text as dt_vencimento,
              (current_date - t.dt_vencimento) as dias_atraso,
              td.descricao as tipo_doc, t.tipo_doc_id,
              sc.nome as sit_cobranca, t.situacao_cobranca_id,
              t.sacado_id, s.nome as sacado, s.email as sac_email, s.celular as sac_celular, s.telefone as sac_telefone,
              s.cpf_cnpj as sacado_doc,
              b.cedente_id, ced.nome as cedente, ced.email as ced_email, ced.celular as ced_celular,
              ced.telefone as ced_telefone, ced.cpf_cnpj as cedente_doc, rf.email as rf_email,
              b.numero as bordero_numero, e.nome_fantasia as empresa_nome
         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa s on s.id = t.sacado_id
         left join pessoa ced on ced.id = b.cedente_id
         left join pessoa rf on rf.id = ced.resp_financeiro_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
        where ${cond.join(' and ')}
        order by t.dt_vencimento desc, t.id desc
        limit ${LIMITE}`, params)).rows;

    // último contato (log) por alvo
    const col = alvo === 'cedente' ? 'cedente_id' : 'sacado_id';
    const contatos = (await query(
      `select ${col} as alvo_id, max(dt_envio) as ultimo, string_agg(distinct canal, ',') as canais
         from cobranca_envio where ${col} is not null group by ${col}`)).rows;
    const cMap = {};
    contatos.forEach(c => { cMap[c.alvo_id] = { ultimo: c.ultimo, canais: c.canais }; });

    // última cobrança de cada título (log de envios): data + canal
    const tMap = {};
    if (rows.length) {
      const ult = (await query(
        `select distinct on (tid) tid, envio_id, dt_envio as ultimo, canal, criado_por
           from (select unnest(titulo_ids) as tid, id as envio_id, dt_envio, canal, criado_por
                   from cobranca_envio where titulo_ids && $1::bigint[]) x
          where tid = any($1::bigint[])
          order by tid, dt_envio desc`, [rows.map(r => r.id)])).rows;
      ult.forEach(u => { tMap[u.tid] = { id: u.envio_id, ultimo: u.ultimo, canal: u.canal, por: u.criado_por }; });
    }
    const grupos = {};
    for (const t of rows) {
      const k = (alvo === 'cedente' ? t.cedente_id : t.sacado_id) || 0;
      if (!grupos[k]) grupos[k] = {
        alvo_id: k, sacado_id: alvo === 'sacado' ? t.sacado_id : null, cedente_id: alvo === 'cedente' ? t.cedente_id : null,
        nome: (alvo === 'cedente' ? t.cedente : t.sacado) || (alvo === 'cedente' ? '(sem cedente)' : '(sem sacado)'),
        email: (alvo === 'cedente' ? t.ced_email : t.sac_email) || '',
        email_rf: (alvo === 'cedente' ? t.rf_email : '') || '',
        celular: (alvo === 'cedente' ? t.ced_celular : t.sac_celular) || '',
        telefone: (alvo === 'cedente' ? t.ced_telefone : t.sac_telefone) || '',
        doc: (alvo === 'cedente' ? t.cedente_doc : t.sacado_doc) || '',
        contato: cMap[k] || null, total: 0, titulos: []
      };
      // baixa parcial (mesma regra da Consulta/Baixa): vale o saldo que falta, com aviso "parcial"
      const vt = Number(t.valor_titulo) || 0;
      const sd = t.saldo_devedor != null ? Number(t.saldo_devedor) : vt;
      const parcial = Number(t.valor_baixa) > 0 && sd < vt - 0.005 && sd > 0.005;
      const saldo = parcial ? sd : vt;
      grupos[k].total += saldo;
      grupos[k].titulos.push({
        id: t.id, numero_doc: t.numero_doc, tipo_doc: t.tipo_doc, tipo_doc_id: t.tipo_doc_id,
        dt_vencimento: t.dt_vencimento, dias_atraso: t.dias_atraso, valor_titulo: saldo,
        parcial, valor_original: vt,
        sit_cobranca: t.sit_cobranca, cedente: t.cedente, cedente_doc: t.cedente_doc, sacado: t.sacado,
        bordero_numero: t.bordero_numero, empresa: t.empresa_nome,
        ultima_cobranca: tMap[t.id] || null
      });
    }
    Object.values(grupos).forEach(g => g.titulos.sort((a, b) => String(a.dt_vencimento).localeCompare(String(b.dt_vencimento)) || a.id - b.id));
    // cedentes em ordem alfabética (pedido do Leo 10/12); sacados continuam pelo maior valor
    const sacados = Object.values(grupos).sort((a, b) => alvo === 'cedente'
      ? String(a.nome).localeCompare(String(b.nome), 'pt-BR') : b.total - a.total);
    const chaveModelo = alvo === 'cedente' ? 'cobranca_cedentes_modelo' : MODELO_CHAVE;
    const modelo = ((await query(`select valor from app_config where chave=$1`, [chaveModelo])).rows[0] || {}).valor || '';
    const totalGeral = sacados.reduce((s, x) => s + x.total, 0);
    // dados oficiais p/ {empresa}/{pix} (recebedor é sempre a Negocial, empresa oficial)
    const emp = (await query(`select nome_fantasia, cnpj from empresa where oficial = true order by id limit 1`)).rows[0] || {};

    res.json({
      alvo,
      empresa: { nome: emp.nome_fantasia || 'Negocial', pix: emp.cnpj || '' },
      modelo, sacados,
      resumo: { sacados: sacados.length, titulos: rows.length, total: totalGeral, truncado: rows.length >= LIMITE }
    });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /envios -> registra uma cobrança enviada (log)
router.post('/envios', exigeLogin, async (req, res) => {
  try {
    const sacadoId = Number(req.body.sacado_id) || null;
    const cedenteId = Number(req.body.cedente_id) || null;
    if (!sacadoId && !cedenteId) return res.status(400).json({ error: 'Informe o sacado ou o cedente' });
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    const canal = ['email', 'whatsapp', 'ambos'].includes(req.body.canal) ? req.body.canal : 'ambos';
    const texto = String(req.body.texto || '').slice(0, 4000);
    const r = await query(
      `insert into cobranca_envio (sacado_id, cedente_id, titulo_ids, canal, texto, criado_por)
       values ($1,$2,$3,$4,$5,$6) returning id`,
      [sacadoId, cedenteId, titIds, canal, texto, (req.user && req.user.nome) || null]);
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /envio-email/info -> contas de e-mail do servidor e se o usuário tem assinatura
router.get('/envio-email/info', exigeLogin, async (req, res) => {
  try {
    res.json({ contas_email: mail.accounts().map(a => ({ id: a.id, nome: a.nome })), tem_assinatura: !!(await mail.assinaturaDe(req.user)) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /pdf { arquivo, html } -> devolve o PDF (para baixar e arrastar para o WhatsApp,
// que não aceita anexo por link). Usado na cobrança de vencidos e no aviso de cessão.
router.post('/pdf', exigeLogin, async (req, res) => {
  try {
    if (!req.body.html) return res.status(400).json({ error: 'Faltou o conteúdo do PDF' });
    const nome = String(req.body.arquivo || 'Documento').replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) + '.pdf';
    const [pdf] = await htmlsParaPdf([{ nome, html: String(req.body.html) }]);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="' + encodeURIComponent(nome) + '"; filename*=UTF-8\'\'' + encodeURIComponent(nome));
    res.send(pdf.buffer);
  } catch (e) { res.status(502).json({ error: 'Não consegui gerar o PDF: ' + String(e.message || e).split('\n')[0] }); }
});

// POST /envio-email { sacado_id|cedente_id, titulo_ids, acct, to, bcc, assunto, texto, arquivo, pdf_html, assinatura }
// -> envia a relação de vencidos em PDF pelo SMTP da Negocial (cópia em Enviados) e registra no log de cobrança
router.post('/envio-email', exigeLogin, async (req, res) => {
  try {
    const sacadoId = Number(req.body.sacado_id) || null;
    const cedenteId = Number(req.body.cedente_id) || null;
    if (!sacadoId && !cedenteId) return res.status(400).json({ error: 'Informe o sacado ou o cedente' });
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    if (!titIds.length) return res.status(400).json({ error: 'Marque ao menos um título' });
    const to = String(req.body.to || '').trim();
    const re = /^[^@\s]+@[^@\s]+\.[^@\s]+(\s*[,;]\s*[^@\s]+@[^@\s]+\.[^@\s]+)*$/;
    if (!re.test(to)) return res.status(400).json({ error: 'E-mail do destinatário inválido' });
    const bcc = String(req.body.bcc || '').trim();
    if (bcc && !re.test(bcc)) return res.status(400).json({ error: 'E-mail da cópia oculta inválido' });
    if (!req.body.pdf_html) return res.status(400).json({ error: 'Faltou a relação em PDF' });
    const texto = String(req.body.texto || '');
    const nomePdf = String(req.body.arquivo || 'Títulos vencidos').replace(/\.pdf$/i, '')
      .replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) + '.pdf';
    let anexos;
    try { anexos = (await htmlsParaPdf([{ nome: nomePdf, html: String(req.body.pdf_html) }])).map(p => ({ filename: p.nome, content: p.buffer, contentType: 'application/pdf' })); }
    catch (e) { return res.status(502).json({ error: 'Não consegui gerar o PDF no servidor: ' + String(e.message || e).split('\n')[0] }); }
    const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#141414">' +
      texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</div>';
    const assunto = String(req.body.assunto || 'Relação de títulos vencidos').slice(0, 300);
    let r;
    try {
      r = await mail.enviar(req.body.acct, {
        to: to.replace(/;/g, ','), bcc: bcc ? bcc.replace(/;/g, ',') : undefined, subject: assunto,
        text: texto, html, attachments: anexos,
        assinatura: req.body.assinatura === false ? null : await mail.assinaturaDe(req.user)
      });
    } catch (e) { return res.status(502).json({ error: String(e.message || e).slice(0, 300) }); }
    if (r.aceitos && !r.aceitos.length) return res.status(502).json({ error: 'O servidor de e-mail recusou o destinatário: ' + (r.recusados || []).join(', ') });
    const log = await query(
      `insert into cobranca_envio (sacado_id, cedente_id, titulo_ids, canal, texto, criado_por)
       values ($1,$2,$3,'email',$4,$5) returning id`,
      [sacadoId, cedenteId, titIds, ('Para: ' + to + (bcc ? ' · Cco: ' + bcc : '') + '\n' + texto).slice(0, 4000), (req.user && req.user.nome) || null]);
    res.json({ ok: true, id: log.rows[0].id, conta: r.conta, para: to, cco: bcc || '', anexos: anexos.map(a => a.filename), copia_enviados: r.copiaEnviados,
      pasta_enviados: r.pastaEnviados, erro_enviados: r.erroEnviados, aceitos: r.aceitos || [], recusados: r.recusados || [],
      quando: new Date().toISOString() });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// DELETE /envios/:id -> desfaz um registro de cobrança (ex.: clicou no WhatsApp mas não mandou)
router.delete('/envios/:id', exigeLogin, async (req, res) => {
  try {
    const r = await query(`delete from cobranca_envio where id=$1 returning id`, [Number(req.params.id) || 0]);
    if (!r.rows.length) return res.status(404).json({ error: 'Registro não encontrado' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// GET /envios?sacado_id= -> histórico de cobranças de um sacado
router.get('/envios', exigeLogin, async (req, res) => {
  try {
    const sacadoId = Number(req.query.sacado_id) || 0;
    const cedenteId = Number(req.query.cedente_id) || 0;
    const w = sacadoId ? 'where sacado_id=$1' : (cedenteId ? 'where cedente_id=$1' : '');
    const rows = (await query(
      `select id, sacado_id, cedente_id, canal, dt_envio, criado_por, array_length(titulo_ids,1) as qtd_titulos
         from cobranca_envio ${w}
        order by dt_envio desc limit 200`, (sacadoId || cedenteId) ? [sacadoId || cedenteId] : [])).rows;
    res.json({ envios: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ===== INSTRUÇÕES BANCÁRIAS (CNAB) =====

// catálogo de ocorrências que podem ser lançadas manualmente
router.get('/instrucoes/ocorrencias', exigeLogin, (req, res) => {
  res.json({ ocorrencias: Object.keys(OCORRENCIAS).map(c => ({ codigo: c, nome: OCORRENCIAS[c] })) });
});

// busca de títulos com boleto registrado no banco (para lançar instrução manual)
router.get('/instrucoes/titulos', exigeLogin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const params = [];
    const cond = [`t.nosso_numero is not null`, `t.nosso_numero<>''`, `coalesce(t.cobranca_remessa,false)=true`];
    if (q) {
      cond.push(condBusca(q, params, { nomes: ['s.nome'], docs: ['s.cpf_cnpj'], extras: ['t.numero_doc', 't.nosso_numero'] }));
    }
    const rows = (await query(
      `select t.id, t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0),t.valor_titulo) as valor, t.situacao,
              s.nome as sacado, b.numero as bordero_numero
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
        where ${cond.join(' and ')}
        order by t.dt_vencimento nulls last, t.id desc limit 100`, params)).rows;
    res.json({ titulos: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// lista instruções (pendentes / enviadas / canceladas)
router.get('/instrucoes', exigeLogin, async (req, res) => {
  try {
    const status = ['P', 'E', 'C'].includes(req.query.status) ? req.query.status : null;
    const params = [];
    const cond = [];
    if (status) { params.push(status); cond.push(`i.status=$${params.length}`); }
    const rows = (await query(
      `select i.id, i.titulo_id, i.ocorrencia, i.descricao, i.nova_data::text as nova_data, i.valor,
              i.status, i.origem, i.obs, i.criado_por, i.dt_criacao::text as dt_criacao,
              i.dt_envio::text as dt_envio, i.remessa_id,
              t.numero_doc, t.nosso_numero, t.dt_vencimento::text as dt_vencimento,
              s.nome as sacado, b.numero as bordero_numero, e.nome_fantasia as empresa
         from instrucao_bancaria i
         join titulo t on t.id=i.titulo_id
         join bordero b on b.id=t.bordero_id
         left join empresa e on e.id=b.empresa_id
         left join pessoa s on s.id=t.sacado_id
        ${cond.length ? 'where ' + cond.join(' and ') : ''}
        order by (i.status='P') desc, i.id desc limit 500`, params)).rows;
    res.json({ instrucoes: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// lança uma instrução manual {titulo_id, ocorrencia, nova_data?, valor?, obs?}
router.post('/instrucoes', exigeLogin, async (req, res) => {
  try {
    const titulo_id = Number(req.body.titulo_id);
    const ocorrencia = String(req.body.ocorrencia || '');
    if (!titulo_id) return res.status(400).json({ error: 'Escolha o título' });
    if (!OCORRENCIAS[ocorrencia]) return res.status(400).json({ error: 'Ocorrência inválida' });
    if (ocorrencia === '06' && !/^\d{4}-\d{2}-\d{2}$/.test(req.body.nova_data || '')) return res.status(400).json({ error: 'Informe a nova data de vencimento' });
    if (ocorrencia === '04' && !(Number(req.body.valor) > 0)) return res.status(400).json({ error: 'Informe o valor do abatimento' });
    const id = await criarInstrucao(query, {
      titulo_id, ocorrencia, origem: 'manual',
      nova_data: req.body.nova_data || null, valor: req.body.valor,
      obs: req.body.obs || null, criado_por: req.user && req.user.nome,
      exigeRegistrado: true
    });
    if (!id) return res.status(409).json({ error: 'Este título não tem boleto registrado no banco — não há o que instruir.' });
    res.json({ ok: true, id });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// cancela uma instrução pendente
router.post('/instrucoes/:id/cancelar', exigeLogin, async (req, res) => {
  try {
    const r = await query(`update instrucao_bancaria set status='C' where id=$1 and status='P' returning id`, [Number(req.params.id)]);
    if (!r.rows.length) return res.status(409).json({ error: 'Instrução não encontrada ou já enviada' });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

module.exports = router;
module.exports.boletoDoTitulo = boletoDoTitulo;
module.exports.atualizaVencido = atualizaVencido;
