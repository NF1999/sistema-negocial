'use strict';
// Cobrança de vencidos: lista títulos vencidos em aberto (duplicatas e cheques devolvidos),
// agrupados por sacado, com contatos; dispara e-mail/WhatsApp (link) e registra log de envios.
const express = require('express');
const { query, pool } = require('../db');
const { exigeLogin, exigeDiretoria } = require('../auth');
const bb = require('../boleto_bradesco');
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
    sacador: t.cedente || ''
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
    const empresa = 1; // boletos só na Negocial (conta Bradesco); só duplicata gera boleto
    const cfg = await contaBancaria(empresa);
    // só títulos ativos na carteira: em aberto (N) ou prorrogado (P) e situação de cobrança "Em carteira"
    // (1) ou sem situação; exclui acordo, cheque devolvido, protesto, jurídico, negativado etc.
    const cond = [`t.situacao in ('N','P')`, `b.empresa_id = $1`, `t.tipo_doc_id = 2`, `coalesce(t.situacao_cobranca_id,1) = 1`];
    const params = [empresa];
    const add = (sql, val) => { params.push(val); cond.push(sql.replace('$$', '$' + params.length)); };
    if (req.query.de) add(`t.dt_vencimento >= $$::date`, String(req.query.de).slice(0, 10));
    if (req.query.ate) add(`t.dt_vencimento <= $$::date`, String(req.query.ate).slice(0, 10));
    if (req.query.so_sem_boleto === '1') cond.push(`(t.nosso_numero is null or t.nosso_numero='')`);
    if (req.query.q) {
      const like = '%' + String(req.query.q).trim() + '%';
      params.push(like);
      cond.push(`(s.nome ilike $${params.length} or ced.nome ilike $${params.length} or t.numero_doc ilike $${params.length} or b.numero::text ilike $${params.length})`);
    }
    const rows = (await query(
      `select t.id, t.numero_doc, t.dt_vencimento::text as dt_vencimento,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              t.nosso_numero, td.descricao as tipo_doc,
              s.nome as sacado, s.cpf_cnpj as sacado_doc,
              ced.nome as cedente, b.id as bordero_id, b.numero as bordero_numero
         from titulo t
         join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where ${cond.join(' and ')}
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id
        limit 2000`, params)).rows;
    res.json({ conta: cfg ? { banco: cfg.banco, carteira: cfg.carteira, agencia: cfg.agencia, conta: cfg.conta } : null, titulos: rows });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/emitir { titulo_ids } -> aloca nosso número (se faltar) e devolve os dados dos boletos
router.post('/boletos/emitir', exigeLogin, async (req, res) => {
  const client = await pool.connect();
  try {
    const empresa = Number(req.body.empresa) || 1;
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
                ced.nome as cedente
           from titulo t join bordero b on b.id=t.bordero_id
           left join pessoa s on s.id=t.sacado_id
           left join pessoa ced on ced.id=b.cedente_id
          where t.id=$1 and b.empresa_id=$2`, [id, empresa])).rows[0];
      if (!t) continue;
      if (!t.nosso_numero) {
        const seq = (await client.query(`update banco_config set nosso_numero_seq = nosso_numero_seq + 1 where id=$1 returning nosso_numero_seq`, [cfg.id])).rows[0].nosso_numero_seq;
        const nn = bb.pad(seq, 11);
        await client.query(`update titulo set nosso_numero=$1, banco_id=$2, agencia_id=$3 where id=$4`, [nn, cfg.banco, cfg.agencia, id]);
        t.nosso_numero = nn;
      }
      out.push(dadosBoleto(cfg, t));
    }
    await client.query('commit');
    res.json({ ok: true, boletos: out, conta: contaPub(cfg) });
  } catch (e) { await client.query('rollback'); res.status(500).json({ error: String(e.message || e) }); }
  finally { client.release(); }
});

// GET /boletos/:id/dados -> dados completos para renderizar/2ª via (precisa já ter nosso número)
router.get('/boletos/:id/dados', exigeLogin, async (req, res) => {
  try {
    const t = (await query(
      `select t.id, t.numero_doc, t.dt_vencimento::text as dt_vencimento, t.nosso_numero, t.banco_id,
              coalesce(nullif(t.saldo_devedor,0), t.valor_titulo) as valor_boleto,
              b.empresa_id, s.nome as sacado, s.cpf_cnpj as sacado_doc, s.endereco as sacado_endereco,
              ced.nome as cedente
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
         left join pessoa ced on ced.id=b.cedente_id
        where t.id=$1`, [Number(req.params.id)])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    // usa a conta pela qual o boleto foi emitido (banco gravado no título); persiste após transferir empresa
    const cfg = (await contaPorBanco(t.banco_id)) || (await contaBancaria(1));
    if (!cfg) return res.status(400).json({ error: 'Sem conta bancária configurada' });
    if (!t.nosso_numero) return res.status(400).json({ error: 'Título ainda sem boleto emitido' });
    res.json({ boleto: dadosBoleto(cfg, t), conta: contaPub(cfg) });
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
              b.numero as bordero_numero
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
        where t.tipo_doc_id=2 and t.situacao in ('N','P')
          and t.nosso_numero is not null and t.nosso_numero<>''
          and t.banco_id=$1 and coalesce(t.cobranca_remessa,false)=false and coalesce(t.situacao_cobranca_id,1)=1
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id
        limit 2000`, [cfg.banco])).rows;
    // o Bradesco rejeita registro sem CEP válido do pagador -> separa os pendentes
    const prontos = [], semCep = [];
    rows.forEach(t => { const o = { ...t, cep: cepDoSacado(t) }; delete o.sacado_endereco; (o.cep ? prontos : semCep).push(o); });
    const total = prontos.reduce((s, t) => s + Number(t.valor_boleto || 0), 0);
    res.json({ titulos: prontos, sem_cep: semCep, total, proxima_sequencia: Number(cfg.remessa_seq) + 1 });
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
              s.nome as sacado, s.cpf_cnpj as sacado_doc, s.cep as sacado_cep, s.endereco as sacado_endereco
         from titulo t join bordero b on b.id=t.bordero_id
         left join pessoa s on s.id=t.sacado_id
        where t.tipo_doc_id=2 and t.situacao in ('N','P')
          and t.nosso_numero is not null and t.nosso_numero<>''
          and t.banco_id=$1 and coalesce(t.cobranca_remessa,false)=false and coalesce(t.situacao_cobranca_id,1)=1${filtroIds}
        order by b.numero nulls last, b.id, t.dt_vencimento, t.id`, params)).rows;
    // só entram na remessa os títulos com CEP válido do pagador (exigência do banco)
    const rows = todos.filter(t => cepDoSacado(t));
    const semCep = todos.length - rows.length;
    if (!rows.length) {
      await client.query('rollback');
      return res.status(400).json({ error: semCep
        ? ('Nenhum título com CEP do pagador. ' + semCep + ' título(s) sem CEP — preencha o CEP no cadastro do sacado (botão Receita) antes de gerar a remessa.')
        : 'Nenhum título de boleto pendente de remessa.' });
    }

    const seq = Number(cfg.remessa_seq) + 1;
    const hoje = new Date();
    const titulos = rows.map(t => {
      const cep = cepPartes(t);
      return { ...t, sacado_cep_pref: cep.pref, sacado_cep_suf: cep.suf };
    });
    const conteudo = cnab.gerarRemessa(cfg, titulos, hoje, seq);

    const p = n => String(n).padStart(2, '0');
    const nomeArq = 'CB' + p(hoje.getDate()) + p(hoje.getMonth() + 1) + String(seq).slice(-2) + '.REM';
    const titIds = rows.map(t => Number(t.id));
    const total = rows.reduce((s, t) => s + Number(t.valor_boleto || 0), 0);

    await client.query(`update banco_config set remessa_seq=$1, atualizado_em=now() where id=$2`, [seq, cfg.id]);
    await client.query(`update titulo set cobranca_remessa=true where id = any($1::bigint[])`, [titIds]);
    await client.query(
      `insert into cnab_remessa(banco_config_id, sequencia, arquivo_nome, qtd_titulos, valor_total, titulo_ids, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7)`,
      [cfg.id, seq, nomeArq, titIds.length, total, titIds, (req.user && req.user.nome) || null]);
    await client.query('commit');

    res.json({ ok: true, arquivo_nome: nomeArq, sequencia: seq, qtd: titIds.length, total, sem_cep: semCep, conteudo });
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
const { recalcBordero } = require('./operacoes');

// casa cada registro do retorno com o título pelo nosso número (banco 237)
async function casaTitulos(registros, exec) {
  const run = exec || query;
  const nums = [...new Set(registros.map(r => r.nosso_numero).filter(x => x && x !== '0'))];
  if (!nums.length) return {};
  const rows = (await run(
    `select t.id, t.nosso_numero, t.situacao, t.valor_titulo, t.bordero_id, t.sacado_id,
            s.nome as sacado, b.numero as bordero_numero
       from titulo t left join pessoa s on s.id=t.sacado_id left join bordero b on b.id=t.bordero_id
      where t.banco_id='237' and t.nosso_numero is not null and t.nosso_numero<>''
        and t.nosso_numero::bigint = any($1::bigint[])`, [nums])).rows;
  const map = {};
  rows.forEach(t => { map[String(Number(t.nosso_numero))] = t; });
  return map;
}
function classifica(registros, map) {
  const itens = registros.map(r => {
    const t = map[String(Number(r.nosso_numero))] || null;
    let acao = 'informar', obs = r.ocorrencia_nome;
    if (!t) { acao = 'nao_encontrado'; }
    else if (r.is_liquidacao) { acao = (t.situacao === 'B') ? 'ja_baixado' : 'liquidar'; }
    else if (r.is_baixa) { acao = (t.situacao === 'B') ? 'ja_baixado' : 'baixar'; }
    else if (r.is_rejeicao) { acao = 'rejeitado'; }
    return {
      nosso_numero: r.nosso_numero, ocorrencia: r.ocorrencia, ocorrencia_nome: r.ocorrencia_nome,
      numero_doc: r.numero_doc, dt_ocorrencia: r.dt_ocorrencia, dt_credito: r.dt_credito,
      valor_titulo: r.valor_titulo, valor_pago: r.valor_pago, juros_mora: r.juros_mora,
      desconto: r.desconto, abatimento: r.abatimento, tarifa: r.tarifa,
      titulo_id: t ? t.id : null, sacado: t ? t.sacado : null, bordero_numero: t ? t.bordero_numero : null,
      situacao_atual: t ? t.situacao : null, acao, obs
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
    const borderos = new Set();
    let liquidados = 0, baixados = 0;
    for (const i of itens) {
      if (i.acao === 'liquidar' || i.acao === 'baixar') {
        const dt = i.dt_credito || i.dt_ocorrencia || null;
        const valor = i.acao === 'liquidar' ? (i.valor_pago || i.valor_titulo || 0) : (i.valor_titulo || 0);
        const juros = i.acao === 'liquidar' ? (i.juros_mora || 0) : 0;
        await client.query(
          `update titulo set situacao='B', dt_baixa=coalesce($1::date,current_date), valor_baixa=$2,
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

// ---- Preenchimento de CEP/cidade/UF em lote pela Receita (BrasilAPI) ----
// Envia só o CNPJ (identificador público da empresa) ao serviço.
async function buscaEndereco(cnpj) {
  const digits = String(cnpj || '').replace(/\D/g, '');
  if (digits.length !== 14) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + digits, {
      signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', 'Accept': 'application/json' }
    });
    if (r.status === 429) return { rateLimited: true };
    if (!r.ok) return null;
    const d = await r.json();
    const cep = String(d.cep || '').replace(/\D/g, '').slice(0, 8);
    return { cep, cidade: d.municipio || '', uf: d.uf || '' };
  } catch (e) { return null; } finally { clearTimeout(timer); }
}
function sqlPendentesCep(escopo) {
  // sacados PJ (CNPJ 14 díg) sem CEP; escopo 'carteira' = só os com duplicata ativa (prioridade p/ boletos)
  if (escopo === 'todos') {
    return { sql: `select id, cpf_cnpj from pessoa s where eh_sacado and (cep is null or cep='')
                     and length(regexp_replace(coalesce(cpf_cnpj,''),'[^0-9]','','g'))=14`, cnt: `select count(*) as n from pessoa s where eh_sacado and (cep is null or cep='') and length(regexp_replace(coalesce(cpf_cnpj,''),'[^0-9]','','g'))=14` };
  }
  const base = `from pessoa s where (s.cep is null or s.cep='')
                  and length(regexp_replace(coalesce(s.cpf_cnpj,''),'[^0-9]','','g'))=14
                  and exists (select 1 from titulo t where t.sacado_id=s.id and t.tipo_doc_id=2
                              and t.situacao in ('N','P') and coalesce(t.situacao_cobranca_id,1)=1)`;
  return { sql: `select s.id, s.cpf_cnpj ${base}`, cnt: `select count(*) as n ${base}` };
}

// GET /boletos/cep-lote/pendentes?escopo=carteira|todos -> quantos faltam
router.get('/boletos/cep-lote/pendentes', exigeLogin, async (req, res) => {
  try {
    const q = sqlPendentesCep(req.query.escopo === 'todos' ? 'todos' : 'carteira');
    const n = (await query(q.cnt)).rows[0].n;
    res.json({ restantes: Number(n) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /boletos/cep-lote/processar {escopo, limite} -> preenche um lote e devolve o progresso
router.post('/boletos/cep-lote/processar', exigeLogin, async (req, res) => {
  try {
    const escopo = req.body.escopo === 'todos' ? 'todos' : 'carteira';
    const limite = Math.min(Math.max(Number(req.body.limite) || 20, 1), 40);
    const q = sqlPendentesCep(escopo);
    const alvos = (await query(q.sql + ` order by s.id limit $1`, [limite])).rows;
    let atualizados = 0, falhas = 0, rate = false;
    for (const s of alvos) {
      const e = await buscaEndereco(s.cpf_cnpj);
      if (e && e.rateLimited) { rate = true; break; }
      if (e && e.cep && e.cep.length === 8) {
        await query(`update pessoa set cep=$1, cidade=coalesce(nullif($2,''),cidade), uf=coalesce(nullif($3,''),uf) where id=$4`,
          [e.cep, e.cidade, e.uf, s.id]);
        atualizados++;
      } else { falhas++; }
      await new Promise(r => setTimeout(r, 250)); // respeita o limite da BrasilAPI
    }
    const restantes = Number((await query(q.cnt)).rows[0].n);
    res.json({ processados: alvos.length, atualizados, falhas, restantes, rate_limited: rate });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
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

// ---- Avisos de pendências do cliente (COBRANÇA) ----
const MODELO_PEND = 'pendencias_aviso_modelo';

// GET /pendencias-aviso?empresa=&sentido=C|F|ambos&q= -> pendências abertas agrupadas por cedente
router.get('/pendencias-aviso', exigeLogin, async (req, res) => {
  try {
    const empresa = req.query.empresa ? Number(req.query.empresa) : null;
    const sentido = (req.query.sentido === 'F' || req.query.sentido === 'ambos') ? req.query.sentido : 'C';
    const q = String(req.query.q || '').trim();
    const cond = [`pe.status='A'`];
    const params = [];
    if (empresa) { params.push(empresa); cond.push(`pe.empresa_id=$${params.length}`); }
    if (sentido !== 'ambos') { params.push(sentido); cond.push(`pe.sentido=$${params.length}`); }
    if (q) {
      const like = '%' + q + '%'; const digits = q.replace(/\D/g, '');
      params.push(like); let c = `c.nome ilike $${params.length}`;
      if (digits) { params.push('%' + digits + '%'); c += ` or regexp_replace(coalesce(c.cpf_cnpj,''),'[^0-9]','','g') like $${params.length}`; }
      cond.push('(' + c + ')');
    }
    const rows = (await query(
      `select pe.id, pe.sentido, pe.motivo, pe.valor, pe.dt_criacao::text as criacao,
              pe.cedente_id, c.nome as cedente, c.email, c.celular, c.telefone, c.cpf_cnpj as cedente_doc,
              s.nome as sacado, b.numero as bordero_numero, e.nome_fantasia as empresa, e.oficial, e.cnpj as empresa_cnpj
         from pendencia pe
         join pessoa c on c.id=pe.cedente_id
         left join pessoa s on s.id=pe.sacado_id
         left join bordero b on b.id=pe.bordero_id
         left join empresa e on e.id=pe.empresa_id
        where ${cond.join(' and ')}
        order by c.nome nulls last, pe.dt_criacao
        limit 3000`, params)).rows;

    const contatos = (await query(
      `select cedente_id, max(dt_envio) as ultimo, string_agg(distinct canal, ',') as canais
         from pendencia_aviso_envio group by cedente_id`)).rows;
    const cMap = {}; contatos.forEach(c => { cMap[c.cedente_id] = { ultimo: c.ultimo, canais: c.canais }; });

    const grupos = {};
    let pixEmpresa = '';
    for (const p of rows) {
      if (p.oficial && p.empresa_cnpj) pixEmpresa = p.empresa_cnpj;
      const k = p.cedente_id;
      if (!grupos[k]) grupos[k] = {
        cedente_id: k, nome: p.cedente || '(sem nome)', email: p.email || '',
        celular: p.celular || '', telefone: p.telefone || '', cedente_doc: p.cedente_doc || '',
        contato: cMap[k] || null, total_c: 0, total_f: 0, pendencias: []
      };
      const v = Number(p.valor) || 0;
      if (p.sentido === 'C') grupos[k].total_c += v; else grupos[k].total_f += v;
      grupos[k].pendencias.push({
        id: p.id, sentido: p.sentido, motivo: p.motivo, valor: v,
        criacao: p.criacao, bordero_numero: p.bordero_numero, sacado: p.sacado
      });
    }
    const clientes = Object.values(grupos).sort((a, b) => (b.total_c + b.total_f) - (a.total_c + a.total_f));
    const modelo = ((await query(`select valor from app_config where chave=$1`, [MODELO_PEND])).rows[0] || {}).valor || '';
    const totalC = clientes.reduce((s, x) => s + x.total_c, 0);
    const totalF = clientes.reduce((s, x) => s + x.total_f, 0);
    res.json({
      empresa: { nome: empresa === 2 ? 'NF' : 'Negocial', pix: pixEmpresa },
      modelo, clientes,
      resumo: { clientes: clientes.length, pendencias: rows.length, total_c: totalC, total_f: totalF, truncado: rows.length >= 3000 }
    });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// modelo do aviso de pendências
router.get('/pendencias-aviso/modelo', exigeLogin, async (req, res) => {
  try {
    const r = (await query(`select valor from app_config where chave=$1`, [MODELO_PEND])).rows[0];
    res.json({ modelo: (r && r.valor) || '' });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
router.post('/pendencias-aviso/modelo', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    await query(`insert into app_config(chave,valor) values ($1,$2)
                 on conflict (chave) do update set valor=excluded.valor`, [MODELO_PEND, String(req.body.modelo || '')]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /pendencias-aviso/envio -> registra um aviso enviado (log)
router.post('/pendencias-aviso/envio', exigeLogin, async (req, res) => {
  try {
    const cedenteId = Number(req.body.cedente_id);
    if (!cedenteId) return res.status(400).json({ error: 'Cliente inválido' });
    const ids = Array.isArray(req.body.pendencia_ids) ? req.body.pendencia_ids.map(Number).filter(Boolean) : [];
    const canal = ['email', 'whatsapp', 'ambos'].includes(req.body.canal) ? req.body.canal : 'ambos';
    const texto = String(req.body.texto || '').slice(0, 4000);
    await query(
      `insert into pendencia_aviso_envio (cedente_id, pendencia_ids, canal, texto, criado_por)
       values ($1,$2,$3,$4,$5)`,
      [cedenteId, ids, canal, texto, (req.user && req.user.nome) || null]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

module.exports = router;
