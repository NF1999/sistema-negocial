'use strict';
// Geraldo — análise de crédito.
//  GET  /api/credito/ia/status            -> IA ligada? custo do mês
//  POST /api/credito/analisar             -> regras fixas (custo zero), grava no histórico
//  GET  /api/credito/historico/:pessoaId  -> análises e pareceres anteriores
//  POST /api/credito/pesquisa-ia          -> pesquisa na internet + parecer (Claude, pago por uso)
//  POST /api/credito/aplicar-limite       -> grava o limite sugerido no cadastro
const express = require('express');
const { query } = require('../db');
const { exigeDiretoria } = require('../auth');
const { analisar, POLITICA } = require('../credito_regras');
const serasa = require('../serasa');
const google = require('./google');
const { docOk } = require('../cheque');
const operacoes = require('./operacoes');
const router = express.Router();

const TOL = POLITICA.tolerancia_dias;
// situações de cobrança que contam como ocorrência grave no histórico
const OCORRENCIAS = ['Cartório / protesto', 'Negativado na Serasa', 'Cheque devolvido', 'Cheque reapresentado',
  'Irrecuperável', 'Acordo jurídico', 'Acordo financeiro'];

function empresas(emp) {
  const e = String(emp || '').trim();
  return e === '1' ? [1] : e === '2' ? [2] : [1, 2];
}
const dig = (s) => String(s || '').replace(/\D/g, '');
const N = (v) => (v === null || v === undefined ? 0 : Number(v));

// ---------- Receita Federal (BrasilAPI, dados públicos; só o CNPJ é enviado) ----------
async function receita(cnpj) {
  const d14 = dig(cnpj);
  if (d14.length !== 14) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + d14, {
      signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', Accept: 'application/json' },
    });
    if (r.status === 404) return { situacao: 'NÃO ENCONTRADA' };
    if (!r.ok) return null;
    const x = await r.json();
    return {
      situacao: String(x.descricao_situacao_cadastral || '').trim().toUpperCase() || null,
      abertura: x.data_inicio_atividade || null,
      capital_social: x.capital_social != null ? Number(x.capital_social) : null,
      cnae: x.cnae_fiscal_descricao || null,
      porte: x.porte || x.descricao_porte || null,
      municipio: [x.municipio, x.uf].filter(Boolean).join(' - '),
      socios: (x.qsa || []).map((s) => s.nome_socio).filter(Boolean).slice(0, 8),
      razao_social: x.razao_social || null,
      nome_fantasia: x.nome_fantasia || null,
      uf: x.uf || null,
    };
  } catch (e) { return null; } finally { clearTimeout(timer); }
}

// ---------- levantamento dos dados internos ----------
const SQL_HIST = (filtro) => `
  select
    count(*) filter (where t.situacao <> 'C')::int as titulos_total,
    count(*) filter (where t.situacao = 'B' and t.recompra_bordero_id is null and coalesce(t.baixa_pagante,'sacado') <> 'cedente')::int as pagos,
    count(*) filter (where t.situacao = 'B' and t.recompra_bordero_id is null and coalesce(t.baixa_pagante,'sacado') <> 'cedente'
                       and t.dt_baixa <= t.dt_vencimento + ${TOL})::int as pagos_em_dia,
    avg(t.dt_baixa - t.dt_vencimento) filter (where t.situacao = 'B' and t.dt_baixa > t.dt_vencimento + ${TOL}) as atraso_medio,
    count(*) filter (where t.recompra_bordero_id is not null or t.baixa_pagante = 'cedente')::int as recomprados,
    max(t.valor_titulo) filter (where t.situacao = 'B' and t.recompra_bordero_id is null and coalesce(t.baixa_pagante,'sacado') <> 'cedente'
                       and t.dt_baixa <= t.dt_vencimento + ${TOL}) as maior_pago_em_dia,
    coalesce(sum(t.valor_titulo) filter (where t.situacao <> 'C' and t.dt_vencimento >= current_date - 365), 0) / 12 as vol_mensal_12m,
    count(distinct b.cedente_id)::int as cedentes_qtd,
    count(distinct t.sacado_id)::int as sacados_qtd,
    count(*) filter (where t.situacao in ('N','P') and not coalesce(sc.esconde,false) and t.dt_vencimento < current_date - ${TOL})::int as vencidos_qtd,
    coalesce(sum(coalesce(t.saldo_devedor, t.valor_titulo)) filter (where t.situacao in ('N','P') and not coalesce(sc.esconde,false)
                       and t.dt_vencimento < current_date - ${TOL}), 0) as vencidos_valor,
    coalesce(sum(coalesce(t.saldo_devedor, t.valor_titulo)) filter (where t.situacao in ('N','P') and not coalesce(sc.esconde,false)), 0) as exposicao,
    min(b.dt_movimentacao) as primeira_operacao,
    max(b.dt_movimentacao) as ultima_operacao
  from titulo t
  join bordero b on b.id = t.bordero_id
  left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
  where ${filtro} and b.empresa_id = any($2)`;

const SQL_OCORR = (filtro) => `
  select sc.nome, count(*)::int as n
  from titulo t
  join bordero b on b.id = t.bordero_id
  join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
  where ${filtro} and b.empresa_id = any($2) and sc.nome = any($3)
    and t.dt_vencimento >= current_date - interval '5 years'
  group by sc.nome order by n desc`;

async function levantar(pessoaId, papel, emps) {
  const pes = (await query(
    `select p.*, r.descricao as restricao_desc,
            (select count(*) from fiador f where f.cedente_id = p.id)::int
              + (case when p.fiador_id is not null or coalesce(p.fiador_nome,'') <> '' then 1 else 0 end) as fiadores
       from pessoa p left join restricao r on r.id = p.restricao_id where p.id = $1`, [pessoaId])).rows[0];
  if (!pes) return null;
  const filtro = papel === 'cedente' ? 'b.cedente_id = $1' : 't.sacado_id = $1';
  // títulos em que o próprio cedente é o sacado (coringa trocado na migração) não contam no histórico do cedente
  const filtroCed = papel === 'cedente' ? `${filtro} and t.sacado_id <> b.cedente_id` : filtro;
  const h = (await query(SQL_HIST(filtroCed), [pessoaId, emps])).rows[0];
  const oc = (await query(SQL_OCORR(filtroCed), [pessoaId, emps, OCORRENCIAS])).rows;
  const hist = {
    titulos_total: h.titulos_total, pagos: h.pagos, pagos_em_dia: h.pagos_em_dia,
    atraso_medio: N(h.atraso_medio), recomprados: h.recomprados, maior_pago_em_dia: N(h.maior_pago_em_dia),
    vol_mensal_12m: N(h.vol_mensal_12m), cedentes_qtd: h.cedentes_qtd, sacados_qtd: h.sacados_qtd,
    vencidos_qtd: h.vencidos_qtd, vencidos_valor: N(h.vencidos_valor),
    primeira_operacao: h.primeira_operacao, ultima_operacao: h.ultima_operacao,
    ocorrencias_qtd: oc.reduce((s, r) => s + r.n, 0),
    ocorrencias_txt: oc.map((r) => `${r.n} em ${r.nome}`).join(', '),
  };
  let exposicao = N(h.exposicao);

  if (papel === 'cedente') {
    const v = (await query(
      `select coalesce(sum(valor_titulos) filter (where dt_movimentacao >= current_date - interval '6 months'),0) / 6 as vol6,
              coalesce(sum(valor_titulos) filter (where dt_movimentacao >= current_date - 30),0) as vol1,
              count(*)::int as borderos
         from bordero where cedente_id = $1 and empresa_id = any($2)`, [pessoaId, emps])).rows[0];
    hist.vol_mensal_6m = N(v.vol6); hist.vol_ultimo_mes = N(v.vol1); hist.borderos = v.borderos;
    const top = (await query(
      `select s.nome, sum(coalesce(t.saldo_devedor, t.valor_titulo)) as v
         from titulo t join bordero b on b.id = t.bordero_id join pessoa s on s.id = t.sacado_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
        where b.cedente_id = $1 and t.sacado_id <> b.cedente_id and b.empresa_id = any($2)
          and t.situacao in ('N','P') and not coalesce(sc.esconde,false)
        group by s.nome order by v desc limit 1`, [pessoaId, emps])).rows[0];
    if (top && exposicao > 0) { hist.top_sacado_share = N(top.v) / exposicao; hist.top_sacado_nome = top.nome; }
    // pendências do cedente cruzam as duas empresas (regra do Leo)
    hist.pendencias_valor = N((await query(
      `select coalesce(sum(coalesce(saldo, valor)),0) v from pendencia where cedente_id = $1 and status = 'A' and sentido = 'C'`, [pessoaId])).rows[0].v);
  }

  // vínculos suspeitos: mesma raiz de CNPJ, mesmo telefone ou e-mail entre cedente e sacado
  const outro = papel === 'cedente' ? 't.sacado_id' : 'b.cedente_id';
  const self = papel === 'cedente' ? 'b.cedente_id' : 't.sacado_id';
  const vinc = (await query(
    `select distinct o.id, o.nome,
            (length(regexp_replace(coalesce(o.cpf_cnpj,''),'\\D','','g')) = 14
             and length(regexp_replace(coalesce(me.cpf_cnpj,''),'\\D','','g')) = 14
             and left(regexp_replace(o.cpf_cnpj,'\\D','','g'),8) = left(regexp_replace(me.cpf_cnpj,'\\D','','g'),8)) as raiz,
            (coalesce(o.email,'') <> '' and lower(o.email) = lower(coalesce(me.email,''))) as email,
            (length(regexp_replace(coalesce(o.telefone,''),'\\D','','g')) >= 8
             and regexp_replace(o.telefone,'\\D','','g') in (regexp_replace(coalesce(me.telefone,''),'\\D','','g'), regexp_replace(coalesce(me.celular,''),'\\D','','g'))) as fone
       from titulo t join bordero b on b.id = t.bordero_id
       join pessoa o on o.id = ${outro}
       join pessoa me on me.id = ${self}
      where ${self} = $1 and ${outro} <> $1 and b.empresa_id = any($2)
        and t.dt_vencimento >= current_date - interval '2 years'`, [pessoaId, emps])).rows;
  hist.vinculos = vinc.filter((r) => r.raiz || r.email || r.fone).slice(0, 10).map((r) => ({
    nome: r.nome,
    motivo: [r.raiz && 'a mesma raiz de CNPJ', r.email && 'o mesmo e-mail', r.fone && 'o mesmo telefone'].filter(Boolean).join(' e '),
  }));

  const cart = N((await query(
    `select coalesce(sum(coalesce(t.saldo_devedor, t.valor_titulo)),0) v
       from titulo t join bordero b on b.id = t.bordero_id
       left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
      where t.situacao in ('N','P') and not coalesce(sc.esconde,false) and b.empresa_id = any($1)`, [emps])).rows[0].v);

  return {
    pes, hist, exposicao, carteira_total: cart,
    pessoa: {
      nome: pes.nome, cpf_cnpj: pes.cpf_cnpj, pessoa_fisica: pes.pessoa_fisica ?? dig(pes.cpf_cnpj).length === 11,
      limite: pes.limite, limite_sacado: pes.limite_sacado, restricao: pes.restricao_desc, status: pes.status,
      inativo: pes.inativo, fiadores: pes.fiadores,
      docs: {
        contrato_social: pes.doc_contrato_social, contrato_fomento: pes.doc_contrato_fomento,
        id_socios: pes.doc_id_socios, cartao_cnpj: pes.doc_cartao_cnpj,
      },
    },
  };
}

// ---------- POST /analisar ----------
// body: { pessoa_id, papel, empresa, valor_operacao, manual:{...} }
// Com ?bg=1 (análise com consulta Serasa, que leva minutos) roda em segundo plano: devolve { job } na hora
// e a tela pergunta o andamento em GET /jobs/:id (pedido do Leo, 21/12: não ficar esperando).
const jobs = new Map();
function novoJob() {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const t = { pronto: false, passo: 'começando', inicio: Date.now(), status: null, resultado: null };
  jobs.set(id, t);
  for (const [k, v] of jobs) if (Date.now() - v.inicio > 3 * 3600000) jobs.delete(k);
  return { id, t };
}
router.get('/jobs/:id', exigeDiretoria, (req, res) => {
  const t = jobs.get(req.params.id);
  if (!t) return serasa.quedaAnterior().then((q) => res.json({ pronto: true, status: 500, resultado: { error: 'A análise se perdeu (o servidor reiniciou no meio). Faça de novo.' + serasa.textoQueda(q) } }));
  res.json({ pronto: t.pronto, passo: t.passo, segundos: Math.round((Date.now() - t.inicio) / 1000), status: t.status, resultado: t.resultado });
});
router.post('/analisar', exigeDiretoria, (req, res, next) => {
  if (!req.query.bg) return next();
  const { id, t } = novoJob();
  req._passo = (p) => { t.passo = p; };
  const falso = {
    _st: 200,
    status(c) { this._st = c; return this; },
    json(b) { t.status = this._st; t.resultado = b; t.pronto = true; return this; },
  };
  Promise.resolve(analisarRota(req, falso)).catch((e) => falso.status(500).json({ error: String((e && e.message) || e) }));
  res.json({ job: id });
});
router.post('/analisar', exigeDiretoria, (req, res) => analisarRota(req, res));
async function analisarRota(req, res) {
  try {
    const b = req.body || {};
    const id = Number(b.pessoa_id);
    if (!id) return res.status(400).json({ error: 'Escolha o cliente.' });
    const papel = b.papel === 'cedente' ? 'cedente' : 'sacado';
    const emps = empresas(b.empresa);
    const dados = await levantar(id, papel, emps);
    if (!dados) return res.status(404).json({ error: 'Cadastro não encontrado.' });
    const rec = dig(dados.pessoa.cpf_cnpj).length === 14 ? await receita(dados.pessoa.cpf_cnpj) : null;
    const manual = { ...(b.manual || {}) };
    // Consulta Serasa só quando a caixa "Consultar Serasa" foi marcada para este cliente.
    let ser = null;
    if (b.consultar_serasa) {
      const uf = (rec && rec.uf) || dados.pes.uf || 'BA';
      if (req._passo) req._passo('na fila do robô da Serasa');
      const c = await serasa.consultar(dados.pessoa.cpf_cnpj, { uf, aoPasso: req._passo });
      if (req._passo) req._passo('montando a análise');
      ser = { pedida: true, ok: !!c.ok, motivo: c.motivo || null };
      if (c.ok) {
        Object.assign(ser, {
          relatorio: c.relatorio, uf: c.uf, situacao_receita: c.situacao_receita, detalhe: c.detalhe,
          consultas_anteriores: c.consultas_anteriores, restricoes_qtd: c.restricoes_qtd,
          restricoes_valor: c.restricoes_valor, protestos_qtd: c.protestos_qtd,
        });
      }
      if (c.ok) {
        try { await trocaNomeProvisorio(dados.pessoa, c.nome); } catch (e) { /* nome fica o provisório */ }
        ['score', 'restricoes_qtd', 'restricoes_valor', 'protestos_qtd', 'acoes_qtd'].forEach((k) => {
          const dest = k === 'score' ? 'serasa_score' : k;
          if (manual[dest] == null && c[k] != null) manual[dest] = c[k];
        });
        if (c.pdf) {
          try {
            const f = await google.arquivaConsulta(papel, dados.pessoa.nome, dados.pessoa.cpf_cnpj, c.pdf,
              `Serasa ${new Date().toISOString().slice(0, 10)} - ${dados.pessoa.nome}.pdf`, 'application/pdf');
            ser.link = f.link; ser.pasta_link = f.pasta_link;
          } catch (e) { ser.erro_drive = String(e.message || e); }
        }
      }
    }
    // Sem robô: a consulta Serasa anexada em PDF ou os números digitados também contam (e aparecem na análise e no PDF).
    if (!ser || !ser.ok) {
      const sp = b.serasa_pdf && typeof b.serasa_pdf === 'object' ? b.serasa_pdf : null;
      const lido = sp && sp.lido && typeof sp.lido === 'object' ? sp.lido : null;
      const temManual = ['serasa_score', 'restricoes_qtd', 'restricoes_valor', 'protestos_qtd', 'acoes_qtd'].some((k) => manual[k] != null);
      if (lido || temManual || (sp && sp.link)) {
        const pedidaAntes = ser;
        ser = {
          ok: true, origem: lido ? 'pdf' : temManual ? 'manual' : 'pdf_sem_leitura',
          relatorio: (lido && lido.relatorio) || (temManual ? 'dados digitados' : 'PDF anexado'),
          situacao_receita: lido && lido.situacao_receita || null, detalhe: lido && lido.detalhe || null,
          consultas_anteriores: lido && lido.consultas_anteriores || [],
          restricoes_qtd: manual.restricoes_qtd != null ? Number(manual.restricoes_qtd) : lido ? lido.restricoes_qtd : null,
          restricoes_valor: manual.restricoes_valor != null ? Number(manual.restricoes_valor) : lido ? lido.restricoes_valor : null,
          protestos_qtd: manual.protestos_qtd != null ? Number(manual.protestos_qtd) : lido ? lido.protestos_qtd : null,
          score: manual.serasa_score != null ? Number(manual.serasa_score) : null,
          acoes_qtd: manual.acoes_qtd != null ? Number(manual.acoes_qtd) : null,
          cheque: lido && lido.cheque || null,
          link: sp && typeof sp.link === 'string' && /^https:\/\//.test(sp.link) ? sp.link : null,
          pasta_link: sp && typeof sp.pasta_link === 'string' && /^https:\/\//.test(sp.pasta_link) ? sp.pasta_link : null,
          robo_motivo: pedidaAntes && !pedidaAntes.ok ? pedidaAntes.motivo : null,
        };
        if (lido) ['restricoes_qtd', 'restricoes_valor', 'protestos_qtd'].forEach((k) => { if (manual[k] == null && lido[k] != null) manual[k] = lido[k]; });
      }
    }
    const r = analisar({
      papel, pessoa: dados.pessoa, receita: rec, hist: dados.hist,
      carteira_total: dados.carteira_total, exposicao: dados.exposicao,
      valor_operacao: b.valor_operacao, manual,
    });
    if (ser && !ser.ok) r.alertas.push({ nivel: 'atencao', texto: 'Consulta Serasa não feita: ' + ser.motivo, c: 'carater' });
    if (ser && ser.robo_motivo) r.alertas.push({ nivel: 'atencao', texto: 'Robô da Serasa não consultou (' + ser.robo_motivo + '); usei a consulta anexada/digitada.', c: 'carater' });
    if (ser && ser.origem === 'pdf_sem_leitura') r.alertas.push({ nivel: 'atencao', texto: 'O PDF da Serasa foi anexado, mas não consegui ler os números dele. Digite as restrições em "Dados da Serasa" e analise de novo.', c: 'carater' });
    if (ser && ser.erro_drive) r.alertas.push({ nivel: 'atencao', texto: 'Consulta feita, mas não consegui arquivar no Drive: ' + ser.erro_drive, c: null });
    const resultado = { ...r, serasa: ser, receita: rec, hist: dados.hist, carteira_total: dados.carteira_total };
    const ins = (await query(
      `insert into credito_analise (pessoa_id, papel, empresa, valor_operacao, entrada, resultado, nota, classe, limite_sugerido, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, criado_em`,
      [id, papel, emps.length === 1 ? String(emps[0]) : null, Number(b.valor_operacao) || null, manual, resultado,
        r.nota, r.classe, r.limite.sugerido, req.user && (req.user.nome || req.user.login) || null])).rows[0];
    res.json({ id: ins.id, criado_em: ins.criado_em, pessoa: { id, nome: dados.pessoa.nome, cpf_cnpj: dados.pessoa.cpf_cnpj }, ...resultado });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
}

// ---------- Sacado novo pela consulta Serasa (pedido do Leo, 21/12/2026) ----------
// CPF digitado sem nome: o sacado nasce com nome provisório e recebe o nome do relatório da Serasa.
const PROVISORIO = /^SACADO CPF /;
function nomeProvisorio(doc) {
  const d = dig(doc);
  return 'SACADO CPF ' + d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
}
function nomeValido(n) {
  const x = String(n || '').replace(/\s+/g, ' ').trim();
  if (x.length < 3 || !/[A-Za-zÀ-ú]{3}/.test(x)) return null;
  if (/^(situa|receita|data|consult|relat|cnpj|cpf|endere|nome|raz[aã]o|serasa|pefin|refin|protesto|cheque|total)/i.test(x)) return null;
  return x.slice(0, 120);
}
async function trocaNomeProvisorio(pessoa, nome) {
  const n = nomeValido(nome);
  if (!n || !pessoa || !PROVISORIO.test(String(pessoa.nome || ''))) return null;
  const novo = n.toLocaleUpperCase('pt-BR');
  await query('update pessoa set nome = $2 where id = $1', [pessoa.id, novo]);
  pessoa.nome = novo;
  return novo;
}
// Acha no texto do relatório de quem é a consulta: CPF/CNPJ com dígito certo, de preferência logo depois
// do rótulo "CNPJ:"/"CPF:". Fora: Serasa, Negocial e as empresas da lista "Consultas à Serasa".
const NAO_CLIENTE = new Set(['62173620000180', '03391803000102']);
function docDoRelatorio(txt) {
  const t = String(txt || '').replace(/\r/g, '');
  let fora = new Set(NAO_CLIENTE);
  try { (serasa.leRelatorio('\n' + t).consultas_anteriores || []).forEach((c) => fora.add(dig(c.cnpj))); } catch (e) { /* ignora */ }
  const cont = new Map();
  const add = (d, peso, pos) => {
    if (!docOk(d) || fora.has(d)) return;
    const antes = t.slice(Math.max(0, t.lastIndexOf('\n', pos - 1) + 1, pos - 60), pos); // só a mesma linha
    if (/consultad[oa] por|consultante|solicitante|usu[aá]rio|associad|emitid[oa] por/i.test(antes)) return;
    const c = cont.get(d) || { doc: d, pontos: 0, pos };
    c.pontos += peso; cont.set(d, c);
  };
  for (const m of t.matchAll(/(CNPJ|CPF)(?:\s*\/\s*(?:CNPJ|CPF))?[^\d\n]{0,12}(\d[\d.\/ -]{9,19}\d)/gi)) add(dig(m[2]), 10, m.index);
  for (const m of t.matchAll(/\b\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}\b|\b\d{3}\.\d{3}\.\d{3}-\d{2}\b/g)) add(dig(m[0]), 1, m.index);
  const lista = [...cont.values()].sort((a, b) => b.pontos - a.pontos || a.pos - b.pos);
  if (!lista.length) return { doc: null, candidatos: [] };
  // Um só com rótulo (ou bem à frente dos outros) = certeza; senão o Leo escolhe.
  const certo = lista.length === 1 || lista[0].pontos >= 10 && lista[1].pontos < 10;
  let nome = null;
  try { nome = nomeValido(serasa.leRelatorio('\n' + t).nome); } catch (e) { /* ignora */ }
  if (!nome) {
    const m = t.match(/(?:Raz[aã]o social|Nome(?: completo| empresarial)?)\s*:?\s*\n?\s*([^\n]{3,120})/i);
    if (m) nome = nomeValido(m[1]);
  }
  return { doc: certo ? lista[0].doc : null, nome, candidatos: lista.slice(0, 5).map((c) => c.doc) };
}
async function textoDoPdf(buf) {
  try { return (await require('../pdf_texto').textoDoPdf(buf)).text || ''; } catch (e) { return ''; } // PDF-imagem: sem texto
}

// ---------- Serasa: status do robô e PDF anexado à mão ----------
router.get('/serasa/status', exigeDiretoria, (req, res) => res.json(serasa.status()));
// Teste sem custo: o robô só entra no site e abre o Crednet (não consulta ninguém).
// Roda em segundo plano (com o código por e-mail pode passar de 2 min): o POST devolve um número
// e a tela pergunta o andamento em GET /serasa/testar/:id.
const testesSerasa = new Map();
router.post('/serasa/testar', exigeDiretoria, (req, res) => {
  const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const t = { pronto: false, passo: 'abrir o navegador', inicio: Date.now(), resultado: null };
  testesSerasa.set(id, t);
  for (const [k, v] of testesSerasa) if (Date.now() - v.inicio > 3600000) testesSerasa.delete(k);
  serasa.testarLogin((p) => { t.passo = p; })
    .catch((e) => ({ ok: false, motivo: String((e && e.message) || e) }))
    .then((r) => { t.resultado = r; t.pronto = true; });
  res.json({ job: id });
});
router.get('/serasa/testar/:id', exigeDiretoria, (req, res) => {
  const t = testesSerasa.get(req.params.id);
  if (!t) return serasa.quedaAnterior().then((q) => res.json({ pronto: true, resultado: { ok: false, motivo: 'o teste se perdeu (o servidor reiniciou no meio). Tente de novo.' + serasa.textoQueda(q) } }));
  res.json({ pronto: t.pronto, passo: t.passo, segundos: Math.round((Date.now() - t.inicio) / 1000), resultado: t.resultado });
});

// Lê o PDF da consulta Serasa anexado à mão (Crednet ou Achei-Recheque) para entrar na análise (pedido do Leo, 21/12).
// Só devolve o que reconheceu; o Leo confere os números na tela.
function lePdfSerasa(txt) {
  const t = '\n' + String(txt || '').replace(/\r/g, '');
  if (!/serasa|crednet|recheque|PEFIN|REFIN/i.test(t)) return null;
  if (/recheque/i.test(t) && !/PEFIN|REFIN/i.test(t)) {
    const c = serasa.leRecheque(t);
    return { relatorio: 'Achei-Recheque', cheque: c };
  }
  const r = serasa.leRelatorio(t);
  const algum = r.restricoes_valor != null || Object.values(r.detalhe || {}).some(Boolean);
  if (!algum) return null;
  return { relatorio: 'Crednet', situacao_receita: r.situacao_receita, restricoes_qtd: r.restricoes_qtd,
    restricoes_valor: r.restricoes_valor, protestos_qtd: r.protestos_qtd, detalhe: r.detalhe, consultas_anteriores: r.consultas_anteriores };
}

// POST /serasa-pdf?pessoa_id=&papel=&doc=  corpo = bytes do PDF da consulta feita no site
// Arquiva na pasta do cliente no Drive e tenta ler o score do texto (o Leo confere).
// Sem pessoa_id (21/12): acha o CPF/CNPJ no próprio PDF (ou usa o doc digitado), acha o cadastro ou,
// se for sacado, cadastra o sacado novo, e só então arquiva na pasta dele.
router.post('/serasa-pdf', exigeDiretoria, express.raw({ type: () => true, limit: '20mb' }), async (req, res) => {
  try {
    const papel = req.query.papel === 'cedente' ? 'cedente' : 'sacado';
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio.' });
    const txt = await textoDoPdf(req.body);
    let pes = null, novo = false;
    const id = Number(req.query.pessoa_id);
    if (id) {
      pes = (await query('select id, nome, cpf_cnpj from pessoa where id = $1', [id])).rows[0];
      if (!pes) return res.status(404).json({ error: 'Cadastro não encontrado.' });
    } else {
      let doc = dig(req.query.doc);
      let nomeLido = null;
      if (!docOk(doc)) {
        if (!txt.trim()) return res.status(422).json({ error: 'Não consegui ler o texto deste PDF. Digite o CNPJ/CPF no campo e anexe de novo.' });
        const achou = docDoRelatorio(txt);
        nomeLido = achou.nome;
        if (!achou.doc) {
          if (achou.candidatos.length > 1) return res.json({ escolher: achou.candidatos, nome_lido: achou.nome });
          return res.status(422).json({ error: 'Não achei o CPF/CNPJ do consultado neste PDF. Digite o CNPJ/CPF no campo e anexe de novo.' });
        }
        doc = achou.doc;
      } else if (txt.trim()) nomeLido = docDoRelatorio(txt).nome;
      const ex = (await query(`select id, nome, cpf_cnpj, eh_sacado, eh_cedente from pessoa
        where regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') = $1 order by inativo, id limit 1`, [doc])).rows[0];
      if (papel === 'cedente') {
        if (!ex) return res.status(404).json({ error: `O ${doc.length === 14 ? 'CNPJ' : 'CPF'} da consulta não tem cadastro. Cadastre o cedente antes (só o sacado é criado sozinho).` });
        pes = ex;
      } else {
        const g = await operacoes.garanteSacado({ cpf_cnpj: doc, nome: nomeLido || (doc.length === 11 ? nomeProvisorio(doc) : '') });
        if (g.error) return res.status(400).json(g);
        novo = !!g.novo;
        pes = (await query('select id, nome, cpf_cnpj from pessoa where id = $1', [g.id])).rows[0];
      }
      if (nomeLido) await trocaNomeProvisorio(pes, nomeLido);
    }
    let score = null, lido = null;
    if (txt) {
      const m = txt.match(/score[^0-9]{0,40}(\d{1,4})/i);
      if (m && Number(m[1]) <= 1000) score = Number(m[1]);
      try { lido = lePdfSerasa(txt); } catch (e) { /* não leu: só arquiva */ }
    }
    const pessoa = { id: pes.id, nome: pes.nome, cpf_cnpj: pes.cpf_cnpj, novo };
    let f;
    try {
      f = await google.arquivaConsulta(papel, pes.nome, pes.cpf_cnpj, req.body,
        `Serasa ${new Date().toISOString().slice(0, 10)} - ${pes.nome}.pdf`, 'application/pdf');
    } catch (e) {
      const msg = String(e.message || e);
      // o sacado já foi achado/criado: a tela segue com ele mesmo sem o Drive
      return res.json({ ok: true, pessoa, score_lido: score, lido, erro_drive: /não conectado|não configurado/i.test(msg) ? 'O Google Drive não está conectado (UTILITÁRIOS).' : msg });
    }
    res.json({ ok: true, pessoa, link: f.link, pasta_link: f.pasta_link, score_lido: score, lido });
  } catch (e) {
    res.status(500).json({ error: String(e.message || e) });
  }
});

// ---------- GET /historico/:id ----------
router.get('/historico/:id', exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const an = (await query(
      `select id, papel, empresa, valor_operacao, entrada, nota, classe, limite_sugerido, criado_por, criado_em
         from credito_analise where pessoa_id = $1 order by criado_em desc limit 20`, [id])).rows;
    const ia = (await query(
      `select id, analise_id, modelo, parecer, fontes, custo_usd, criado_por, criado_em
         from credito_ia where pessoa_id = $1 and tipo = 'pesquisa' order by criado_em desc limit 10`, [id])).rows;
    res.json({ analises: an, pesquisas: ia });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// ---------- POST /aplicar-limite {pessoa_id, papel, valor} ----------
router.post('/aplicar-limite', exigeDiretoria, async (req, res) => {
  try {
    const b = req.body || {};
    const v = Number(b.valor);
    if (!b.pessoa_id || !(v >= 0)) return res.status(400).json({ error: 'Valor inválido.' });
    const col = b.papel === 'cedente' ? 'limite' : 'limite_sacado';
    const r = await query(`update pessoa set ${col} = $2 where id = $1 returning id, ${col} as valor`, [Number(b.pessoa_id), v]);
    if (!r.rowCount) return res.status(404).json({ error: 'Cadastro não encontrado.' });
    res.json({ ok: true, campo: col, valor: r.rows[0].valor });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// =====================================================================================
// IA: pesquisa na internet + parecer. Usa UMA chave da empresa (ANTHROPIC_API_KEY no Render).
// Sem a chave, o botão avisa e nada é cobrado. Teto mensal de pesquisas: CREDITO_IA_LIMITE_MES.
// =====================================================================================
const IA_MODELO = process.env.CREDITO_IA_MODELO || 'claude-opus-5-5';
const IA_MAX_BUSCAS = Number(process.env.CREDITO_IA_MAX_BUSCAS) || 6;
const IA_LIMITE_MES = Number(process.env.CREDITO_IA_LIMITE_MES) || 100;
// preço por milhão de tokens (US$) e por busca, para registrar o custo de cada pesquisa
const PRECO = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.10, out: 0.50 },
};
const PRECO_BUSCA = 10 / 1000;

let _client = null;
function cliente() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  if (!_client) {
    const Anthropic = require('@anthropic-ai/sdk');
    const C = Anthropic.default || Anthropic;
    // lê ANTHROPIC_API_KEY do ambiente. Chave criada no nível da organização (sem espaço de trabalho)
    // exige o cabeçalho anthropic-workspace-id: ANTHROPIC_WORKSPACE_ID no Render resolve sem trocar a chave.
    const ws = process.env.ANTHROPIC_WORKSPACE_ID;
    _client = new C(ws ? { defaultHeaders: { 'anthropic-workspace-id': ws } } : {});
  }
  return _client;
}

async function usoMes() {
  return (await query(
    `select count(*) filter (where tipo = 'pesquisa')::int n, coalesce(sum(custo_usd),0) usd
       from credito_ia where criado_em >= date_trunc('month', now())`)).rows[0];
}

router.get('/ia/status', exigeDiretoria, async (req, res) => {
  try {
    const u = await usoMes();
    res.json({ ligada: !!process.env.ANTHROPIC_API_KEY, modelo: IA_MODELO, limite_mes: IA_LIMITE_MES,
      usadas_mes: u.n, custo_mes_usd: Number(u.usd) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

const SISTEMA_IA = `Você é o Geraldo, analista de crédito da Negocial Factoring (fomento mercantil, Brasil).
Sua tarefa: pesquisar na internet uma empresa que é cliente (cedente) ou devedora (sacado) e escrever um parecer curto de crédito em português do Brasil, linguagem simples, para os sócios da factoring.

Pesquise, nesta ordem, só o que for útil:
1. Processos judiciais (Jusbrasil, Escavador, tribunais): recuperação judicial, falência, execuções, ações de cobrança, sustação de protesto, ações trabalhistas em volume, e qualquer ação criminal ou cível envolvendo fraude, estelionato, duplicata simulada ou falsificação — da empresa e dos sócios informados.
2. Notícias recentes (últimos 2 anos): crise, demissões, fechamento de unidades, atrasos a fornecedores, investigações, ou, ao contrário, crescimento e contratos novos.
3. Reputação: Reclame Aqui, avaliações, site oficial e redes da empresa (se existe, parece ativa, endereço bate com o cadastro).
4. Setor: se o ramo de atividade está em crise ou em alta no momento.

Regras:
- Cuidado com homônimos: só considere um resultado se o CNPJ, a razão social ou a cidade baterem. Se não tiver certeza, diga que pode ser homônimo.
- Não invente. Se não encontrou nada sobre um ponto, escreva "nada encontrado".
- Não repita os números internos que já vieram na análise; use-os só como contexto.
- Formato da resposta, exatamente nestas seções (texto simples, sem tabelas):
RISCO NA INTERNET: baixo | médio | alto
PROCESSOS: ...
NOTÍCIAS: ...
REPUTAÇÃO E SITE: ...
SETOR: ...
PARECER: 3 a 5 frases juntando a análise interna com o que achou na internet, e se recomenda operar, operar com cautela ou não operar.`;

function montaPedido(pes, rec, a) {
  const linhas = [];
  linhas.push(`Empresa: ${rec && rec.razao_social || pes.nome}${rec && rec.nome_fantasia ? ' (' + rec.nome_fantasia + ')' : ''}`);
  linhas.push(`CNPJ: ${pes.cpf_cnpj}`);
  linhas.push(`Papel para nós: ${a && a.papel === 'cedente' ? 'cedente (cliente que vende os títulos)' : 'sacado (devedor dos títulos)'}`);
  if (rec) {
    if (rec.municipio) linhas.push(`Cidade: ${rec.municipio}`);
    if (rec.cnae) linhas.push(`Atividade: ${rec.cnae}`);
    if (rec.abertura) linhas.push(`Abertura: ${rec.abertura}`);
    if (rec.situacao) linhas.push(`Situação na Receita: ${rec.situacao}`);
    if (rec.socios && rec.socios.length) linhas.push(`Sócios: ${rec.socios.join('; ')}`);
  }
  if (a) {
    linhas.push(`Análise interna (regras): nota ${a.nota}/1000, classe ${a.classe} — ${a.decisao}`);
    (a.alertas || []).slice(0, 8).forEach((x) => linhas.push(`Alerta interno: ${x.texto}`));
  }
  return linhas.join('\n');
}

router.post('/pesquisa-ia', exigeDiretoria, async (req, res) => {
  try {
    const client = cliente();
    if (!client) return res.status(503).json({ error: 'A IA ainda não está ligada. Falta cadastrar a chave ANTHROPIC_API_KEY no Render.', sem_chave: true });
    const u = await usoMes();
    if (u.n >= IA_LIMITE_MES) return res.status(429).json({ error: `Limite de ${IA_LIMITE_MES} pesquisas com IA neste mês atingido.` });

    const b = req.body || {};
    const id = Number(b.pessoa_id);
    const pes = (await query('select id, nome, cpf_cnpj from pessoa where id = $1', [id])).rows[0];
    if (!pes) return res.status(404).json({ error: 'Cadastro não encontrado.' });
    // Só PJ: não pesquisamos pessoa física na internet (LGPD).
    if (dig(pes.cpf_cnpj).length !== 14) return res.status(400).json({ error: 'A pesquisa na internet é só para empresas (CNPJ).' });

    let analise = null;
    if (b.analise_id) {
      const r = (await query('select id, resultado from credito_analise where id = $1 and pessoa_id = $2', [Number(b.analise_id), id])).rows[0];
      if (r) analise = r.resultado;
    }
    const rec = (analise && analise.receita) || await receita(pes.cpf_cnpj);

    const messages = [{ role: 'user', content: montaPedido(pes, rec, analise) }];
    const tools = [{ type: 'web_search_20260209', name: 'web_search', max_uses: IA_MAX_BUSCAS, user_location: { type: 'approximate', country: 'BR' } }];
    let resp; let tin = 0; let tout = 0; let buscas = 0; const blocos = [];
    // o servidor da Anthropic faz as buscas; "pause_turn" = continuar de onde parou
    for (let i = 0; i < 4; i++) {
      resp = await client.beta.messages.create({
        model: IA_MODELO,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        output_config: { effort: 'medium' },
        system: SISTEMA_IA,
        tools,
        messages,
      });
      tin += N(resp.usage && resp.usage.input_tokens) + N(resp.usage && resp.usage.cache_read_input_tokens) + N(resp.usage && resp.usage.cache_creation_input_tokens);
      tout += N(resp.usage && resp.usage.output_tokens);
      buscas += N(resp.usage && resp.usage.server_tool_use && resp.usage.server_tool_use.web_search_requests);
      blocos.push(...resp.content);
      if (resp.stop_reason !== 'pause_turn') break;
      messages.push({ role: 'assistant', content: resp.content });
    }
    if (resp.stop_reason === 'refusal') return res.status(502).json({ error: 'A IA não conseguiu fazer esta pesquisa. Tente de novo mais tarde.' });

    const parecer = blocos.filter((x) => x.type === 'text').map((x) => x.text).join('').trim();
    const fontes = []; const vistos = new Set();
    blocos.forEach((x) => {
      if (x.type === 'web_search_tool_result' && Array.isArray(x.content)) {
        x.content.forEach((s) => { if (s.url && !vistos.has(s.url)) { vistos.add(s.url); fontes.push({ titulo: s.title || s.url, url: s.url }); } });
      }
    });
    const modelo = resp.model || IA_MODELO;
    const pr = PRECO[modelo] || PRECO['claude-opus-5-5'];
    const custo = (tin * pr.in + tout * pr.out) / 1e6 + buscas * PRECO_BUSCA;
    const ins = (await query(
      `insert into credito_ia (pessoa_id, analise_id, modelo, parecer, fontes, tokens_in, tokens_out, buscas, custo_usd, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) returning id, criado_em`,
      [id, b.analise_id ? Number(b.analise_id) : null, modelo, parecer, JSON.stringify(fontes.slice(0, 15)),
        tin, tout, buscas, custo.toFixed(4), req.user && (req.user.nome || req.user.login) || null])).rows[0];
    res.json({ id: ins.id, criado_em: ins.criado_em, modelo, parecer, fontes: fontes.slice(0, 15), buscas, custo_usd: Number(custo.toFixed(4)) });
  } catch (e) {
    const st = e && e.status;
    const msg = st === 401 ? 'Chave da IA inválida. Confira a ANTHROPIC_API_KEY no Render.'
      : st === 429 ? 'A IA está ocupada agora (limite de uso). Tente em alguns minutos.'
      : st === 400 && /credit|balance/i.test(String(e.message)) ? 'Sem crédito na conta da API da Anthropic. Adicione saldo no console.'
      : /workspace/i.test(String(e.message)) ? 'A chave da IA foi criada sem espaço de trabalho: crie uma nova chave no "Default Workspace" do console da Anthropic e troque no Render.'
      : 'Erro na pesquisa com IA: ' + String(e.message || e);
    res.status(502).json({ error: msg });
  }
});

// =====================================================================================
// CHEQUES PELA FOTO (pedido do Leo, 21/12/2026)
// 1) /cheques/ler-foto: a IA lê a foto (um ou mais cheques). Sem a chave da IA, responde sem_chave
//    e o navegador faz a leitura grátis (OCR) e manda o texto para /cheques/ler-texto.
// 2) O Leo confere os cartões; o navegador cadastra o emitente como sacado (/operacoes/sacados/ensure).
// 3) /cheques/gravar: registra o cheque, arquiva a foto na pasta Consultas do sacado e, se marcado,
//    consulta o cheque no Achei-Recheque da Serasa (saber se está sustado).
// =====================================================================================
const cheque = require('../cheque');
const CHEQUE_IA_MODELO = process.env.CHEQUE_IA_MODELO || IA_MODELO;
const MIMES_IA = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

router.post('/cheques/ler-foto', exigeDiretoria, async (req, res) => {
  try {
    const b = req.body || {};
    const mime = MIMES_IA.includes(b.mime) ? b.mime : 'image/jpeg';
    const img = String(b.imagem || '').replace(/^data:[^,]*,/, '');
    if (!img) return res.status(400).json({ error: 'Foto vazia.' });
    const client = cliente();
    if (!client) return res.status(503).json({ sem_chave: true, error: 'A IA ainda não está ligada (falta a chave ANTHROPIC_API_KEY no Render). Vou ler pela leitura grátis.' });
    const r = await cheque.leFotoIA(client, CHEQUE_IA_MODELO, img, mime);
    const u = r.usage;
    const tin = N(u.input_tokens) + N(u.cache_read_input_tokens) + N(u.cache_creation_input_tokens);
    const tout = N(u.output_tokens);
    const pr = PRECO[r.modelo] || PRECO['claude-opus-5-5'];
    const custo = (tin * pr.in + tout * pr.out) / 1e6;
    await query(
      `insert into credito_ia (pessoa_id, modelo, parecer, tokens_in, tokens_out, buscas, custo_usd, criado_por, tipo)
       values (null,$1,$2,$3,$4,0,$5,$6,'cheque')`,
      [r.modelo, `Leitura de foto: ${r.cheques.length} cheque(s)`, tin, tout, custo.toFixed(4),
        req.user && (req.user.nome || req.user.login) || null]).catch(() => {});
    res.json({ fonte: 'ia', cheques: r.cheques, custo_usd: Number(custo.toFixed(4)) });
  } catch (e) {
    const st = e && e.status;
    console.error('[cheques/ler-foto]', st || '', String(e && e.message || e).slice(0, 500));
    const msg = st === 401 ? 'chave da IA inválida: confira a ANTHROPIC_API_KEY no Render'
      : st === 400 && /credit|balance/i.test(String(e.message)) ? 'sem crédito na conta da API da Anthropic'
      : /workspace/i.test(String(e.message)) ? 'a chave da IA foi criada sem espaço de trabalho: crie uma nova chave no "Default Workspace" do console da Anthropic e troque no Render'
      : st === 404 ? `modelo ${CHEQUE_IA_MODELO} não encontrado na conta`
      : (st ? 'erro ' + st + ' da IA: ' : '') + String(e.message || e).slice(0, 300);
    res.status(502).json({ error: msg, usar_ocr: true });
  }
});

router.post('/cheques/ler-texto', exigeDiretoria, (req, res) => {
  res.json({ fonte: 'ocr', cheques: cheque.doTexto((req.body || {}).texto) });
});

// body: { pessoa_id, cheque:{banco,agencia,conta,numero,cmc7,valor,bom_para,praca}, lido_por, consultar, foto, foto_mime }
router.post('/cheques/gravar', exigeDiretoria, async (req, res) => {
  try {
    const b = req.body || {};
    const pes = (await query('select id, nome, cpf_cnpj, uf from pessoa where id = $1', [Number(b.pessoa_id)])).rows[0];
    if (!pes) return res.status(404).json({ error: 'Sacado não encontrado.' });
    const ch = cheque.normaliza({ ...(b.cheque || {}), nome: pes.nome, cpf_cnpj: pes.cpf_cnpj });
    const quem = req.user && (req.user.nome || req.user.login) || null;
    const out = { ok: true };
    // foto na pasta Consultas do sacado (não impede o resto se o Drive falhar)
    let linkFoto = null;
    if (b.foto) {
      try {
        const buf = Buffer.from(String(b.foto).replace(/^data:[^,]*,/, ''), 'base64');
        const f = await google.arquivaConsulta('sacado', pes.nome, pes.cpf_cnpj, buf,
          `Cheque ${ch.numero || ''} - ${new Date().toISOString().slice(0, 10)} - ${pes.nome}.jpg`, b.foto_mime || 'image/jpeg');
        linkFoto = f.link; out.link_foto = f.link; out.pasta_link = f.pasta_link;
      } catch (e) { out.erro_drive = String(e.message || e); }
    }
    let ser = null;
    if (b.consultar) {
      if (!(ch.banco && ch.numero && ch.bom_para && ch.valor > 0)) {
        return res.status(400).json({ error: 'Para consultar o cheque preciso de banco, nº do cheque, data e valor.' });
      }
      // Cheque vai pelo Achei-Recheque (Crednet é para duplicata/empresa), decisão do Leo 21/12/2026.
      const c = await serasa.consultarCheque(pes.cpf_cnpj, ch);
      ser = { ok: !!c.ok, motivo: c.motivo || null };
      if (c.ok) {
        Object.assign(ser, { relatorio: c.relatorio, cheque: c.cheque });
        if (c.pdf) {
          try {
            const f = await google.arquivaConsulta('sacado', pes.nome, pes.cpf_cnpj, c.pdf,
              `Serasa cheque ${ch.numero || ''} ${new Date().toISOString().slice(0, 10)} - ${pes.nome}.pdf`, 'application/pdf');
            ser.link = f.link; ser.pasta_link = f.pasta_link;
          } catch (e) { ser.erro_drive = String(e.message || e); }
        }
      }
      out.serasa = ser;
    }
    const ins = (await query(
      `insert into cheque_consulta (pessoa_id, banco, agencia, conta, numero, cmc7, valor, bom_para, praca, lido_por,
                                    consultado, situacao, resultado, link_pdf, link_foto, criado_por)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) returning id`,
      [pes.id, ch.banco || null, ch.agencia || null, ch.conta || null, ch.numero || null, ch.cmc7 || null, ch.valor,
        ch.bom_para, ch.praca || null, ['ia', 'ocr'].includes(b.lido_por) ? b.lido_por : 'manual',
        !!(ser && ser.ok), ser && ser.ok && ser.cheque ? ser.cheque.situacao : null, ser, ser && ser.link || null, linkFoto, quem])).rows[0];
    out.id = ins.id;
    res.json(out);
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

module.exports = router;
router._teste = { docDoRelatorio, nomeProvisorio, nomeValido };
