'use strict';
const express = require('express');
const { query } = require('../db');
const { exigeLogin } = require('../auth');
const auth = require('../auth');
const drive = require('../drive');
const google = require('./google');
const router = express.Router();

// status da integração com o Drive (para a tela mostrar o botão de upload)
router.get('/drive-status', exigeLogin, async (req, res) => {
  try { res.json({ configurado: await drive.configurado(), precisaAutorizar: drive.temClient() && !(await drive.configurado()) }); }
  catch (e) { res.json({ configurado: false, erro: String(e.message || e) }); }
});

// início da autorização OAuth (abrir no navegador, uma vez) — sem login do app
router.get('/drive-oauth/start', async (req, res) => {
  if (!(await auth.diretoriaPelaQuery(req))) return res.status(403).send('Entre no sistema como Diretoria antes de autorizar o Drive.');
  if (!drive.temClient()) return res.status(503).send('Faltam GOOGLE_OAUTH_CLIENT_ID e GOOGLE_OAUTH_CLIENT_SECRET no servidor.');
  res.redirect(drive.authUrl(await auth.estadoOAuth()));
});
// retorno do Google: troca o código pelo refresh token e guarda no banco
router.get('/drive-oauth/callback', async (req, res) => {
  const page = function (titulo, cor, msg) {
    return '<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + titulo + '</title></head>' +
      '<body style="font-family:Arial,Helvetica,sans-serif;background:#0f0f0f;color:#e8e8e8;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;text-align:center">' +
      '<div style="max-width:440px;padding:28px"><h2 style="color:' + cor + ';margin:0 0 10px">' + titulo + '</h2><p style="line-height:1.6;color:#cfcfcf">' + msg + '</p></div></body></html>';
  };
  try {
    if (req.query.error) return res.send(page('Autorização cancelada', '#e0a', 'Você cancelou a autorização. Pode fechar esta aba e tentar de novo quando quiser.'));
    if (!(await auth.confereEstadoOAuth(req.query.state))) return res.status(403).send(page('Link vencido', '#e0a', 'Abra a autorização de novo a partir do sistema.'));
    if (!req.query.code) return res.status(400).send(page('Faltou o código', '#e0a', 'O Google não enviou o código de autorização. Abra o link de novo.'));
    const ok = await drive.trocarCodigo(String(req.query.code));
    if (ok) return res.send(page('✓ Google Drive conectado!', '#F5C518', 'Pronto. Pode fechar esta aba — os anexos da agenda já sobem direto pro seu Drive.'));
    return res.send(page('Quase lá', '#F5C518', 'Autorizei, mas o Google não devolveu o token de atualização. Abra o link mais uma vez e, na tela do Google, confirme a conta e clique em Permitir.'));
  } catch (e) { res.status(500).send(page('Erro ao conectar', '#e0a', String(e.message || e))); }
});

// upload de anexo para o Drive: corpo = bytes do arquivo; ?nome= e ?pasta=
router.post('/anexo', exigeLogin, express.raw({ type: () => true, limit: '26mb' }), async (req, res) => {
  try {
    if (!(await drive.configurado())) return res.status(503).json({ error: 'O Google Drive ainda não foi configurado no servidor.' });
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio' });
    const nome = String(req.query.nome || 'anexo').slice(0, 200);
    const pasta = req.query.pasta ? String(req.query.pasta).slice(0, 120) : 'Agenda';
    const mime = req.headers['content-type'] || 'application/octet-stream';
    const r = await drive.uploadArquivo(req.body, nome, mime, pasta);
    res.json({ ok: true, link: r.link, nome: r.nome });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ---- datas (UTC, strings YYYY-MM-DD) ----
function ymd(d) { return d.toISOString().slice(0, 10); }
function parse(s) {
  if (s instanceof Date) return new Date(Date.UTC(s.getFullYear(), s.getMonth(), s.getDate()));
  return new Date(String(s).slice(0, 10) + 'T00:00:00Z');
}
function addDays(d, n) { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; }
function addMonths(d, n) {
  const x = new Date(d); const day = x.getUTCDate();
  x.setUTCDate(1); x.setUTCMonth(x.getUTCMonth() + n);
  // mantém o dia, encurtando para o último dia do mês quando necessário
  const ult = new Date(Date.UTC(x.getUTCFullYear(), x.getUTCMonth() + 1, 0)).getUTCDate();
  x.setUTCDate(Math.min(day, ult));
  return x;
}
// aplica a regra de fim de semana E feriado (A=antecipa p/ o dia útil anterior, P=prorroga p/ o próximo dia útil)
function ajustaFimSemana(d, regra, fer) {
  if (!regra) return d;
  const util = (x) => { const w = x.getUTCDay(); return w !== 0 && w !== 6 && !(fer && fer.has(ymd(x))); };
  let x = new Date(d), g = 0;
  while (!util(x) && g++ < 60) x = addDays(x, regra === 'P' ? 1 : -1);
  return x;
}
async function carregaFeriados() {
  try { return new Set((await query(`select to_char(data,'YYYY-MM-DD') as d from feriado`)).rows.map(r => r.d)); }
  catch (e) { return new Set(); }
}

const RECS = ['N', 'D', 'U', 'S', 'DEC', 'M', 'A'];
const PASSO = { D: 1, S: 7, DEC: 10 };
// todas as datas NOMINAIS da série, em ordem, a partir da 1ª (sem limite; quem chama interrompe)
function* serie(item, fer, desde) {
  const base = parse(item.dt_base);
  const r = item.recorrencia || 'N';
  const iv = Math.max(1, Number(item.intervalo) || 1);
  if (r === 'N' || !RECS.includes(r)) { yield base; return; }
  if (r === 'U') { // dias úteis (seg-sex, sem feriado)
    let d = new Date(base), k = 0;
    for (let g = 0; g < 200000; g++) {
      const w = d.getUTCDay();
      if (w !== 0 && w !== 6 && !(fer && fer.has(ymd(d)))) { if (k % iv === 0) yield new Date(d); k++; }
      d = addDays(d, 1);
    }
    return;
  }
  if (PASSO[r]) {
    const p = PASSO[r] * iv;
    let k = 0;
    if (desde && desde > base) k = Math.floor((desde - base) / 86400000 / p);
    for (let g = 0; g < 100000; g++, k++) yield addDays(base, k * p);
    return;
  }
  const mm = r === 'M' ? iv : 12 * iv;
  for (let k = 0; k < 100000; k++) yield addMonths(base, k * mm);
}

// gera as datas nominais de um item dentro de [de, ate], respeitando o fim da série e as exceções
function ocorrencias(item, de, ate, fer, excecoes) {
  const fim = item.dt_fim ? parse(item.dt_fim) : null;
  const out = [];
  for (const d of serie(item, fer, de)) {
    if (d > ate || (fim && d > fim)) break;
    if (d >= de && !(excecoes && excecoes.has(ymd(d)))) out.push(d);
  }
  return out;
}
// data da N-ésima ocorrência (para "termina após N vezes")
function enesima(item, n, fer) {
  let i = 0, ult = parse(item.dt_base);
  for (const d of serie(item, fer)) { ult = d; if (++i >= n) break; }
  return ult;
}
// quantas ocorrências a série teve antes de uma data
function contaAntes(item, ate, fer) {
  let i = 0; const fim = item.dt_fim ? parse(item.dt_fim) : null;
  for (const d of serie(item, fer)) { if (d >= ate || (fim && d > fim)) break; i++; }
  return i;
}

// GET /api/agenda?de=YYYY-MM-DD&ate=YYYY-MM-DD  -> ocorrências já expandidas
router.get('/', async (req, res) => {
  try {
    const de = parse(req.query.de || ymd(new Date()));
    let ate = parse(req.query.ate || req.query.de || ymd(new Date()));
    if (ate < de) ate = de;
    // janela máxima de 1 ano para segurança
    if (addDays(de, 400) < ate) ate = addDays(de, 400);
    const itens = (await query(
      `select i.*, t.nome as tag_nome, t.cor as tag_cor, t.escopo as tag_escopo
         from agenda_item i left join agenda_tag t on t.id=i.tag_id
        where i.ativo = true and i.dt_base <= $1 and (i.dt_fim is null or i.dt_fim >= $2)`,
      [ymd(addDays(ate, 12)), ymd(addDays(de, -12))])).rows;
    const ids = itens.map(i => i.id);
    const feitos = new Set();
    const exc = new Map();
    const fer = await carregaFeriados();
    if (ids.length) {
      (await query(`select item_id, dt_ocorrencia from agenda_concluido where item_id = any($1::int[])`, [ids]))
        .rows.forEach(r => feitos.add(r.item_id + '|' + ymd(parse(r.dt_ocorrencia))));
      (await query(`select item_id, dt_nominal from agenda_excecao where item_id = any($1::int[])`, [ids]))
        .rows.forEach(r => { if (!exc.has(r.item_id)) exc.set(r.item_id, new Set()); exc.get(r.item_id).add(ymd(parse(r.dt_nominal))); });
    }
    const nAnexos = new Map();
    if (ids.length) {
      (await query(`select item_id, dt_ocorrencia, count(*)::int n from agenda_anexo
                     where excluido_em is null and item_id = any($1::int[]) group by 1,2`, [ids]))
        .rows.forEach(r => nAnexos.set(r.item_id + '|' + ymd(parse(r.dt_ocorrencia)), r.n));
    }
    const ocs = [];
    for (const it of itens) {
      // margem de 12 dias: o ajuste de fim de semana/feriado pode trazer para dentro da janela uma data de fora
      for (const nominal of ocorrencias(it, addDays(de, -12), addDays(ate, 12), fer, exc.get(it.id))) {
        const d = ajustaFimSemana(nominal, it.fim_semana, fer);
        if (d < de || d > ate) continue;
        const dt = ymd(d);
        ocs.push({
          id: it.id, tipo: it.tipo, assunto: it.assunto, hora: it.hora || null,
          dt: dt, dt_nominal: ymd(nominal), recorrencia: it.recorrencia, fim_semana: it.fim_semana,
          intervalo: it.intervalo || 1, dt_base: ymd(parse(it.dt_base)),
          dt_fim: it.dt_fim ? ymd(parse(it.dt_fim)) : null, n_vezes: it.n_vezes || null,
          tag_id: it.tag_id, tag_nome: it.tag_nome, tag_cor: it.tag_cor || '#F5C518', tag_escopo: it.tag_escopo,
          anexo: it.anexo || null, empresa_id: it.empresa_id, criado_por: it.criado_por,
          valor: (it.valor != null ? Number(it.valor) : null), conta_id: it.conta_id || null,
          concluido: it.tipo === 'P' ? feitos.has(it.id + '|' + dt) : null,
          n_anexos: nAnexos.get(it.id + '|' + dt) || 0
        });
      }
    }
    ocs.sort((a, b) => a.dt < b.dt ? -1 : a.dt > b.dt ? 1 : (a.hora || '').localeCompare(b.hora || ''));
    res.json({ ocorrencias: ocs });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/agenda/tags
router.get('/tags', async (req, res) => {
  try {
    const rows = (await query(`select id,nome,cor,escopo,ativo from agenda_tag where ativo=true order by escopo, nome`)).rows;
    res.json({ tags: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/agenda/tags  { nome, cor, escopo }
router.post('/tags', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.body.nome || '').trim();
    if (!nome) return res.status(400).json({ error: 'Informe o nome da tag' });
    const cor = /^#[0-9a-fA-F]{6}$/.test(req.body.cor || '') ? req.body.cor : '#F5C518';
    const escopo = req.body.escopo === 'P' ? 'P' : 'E';
    const r = (await query(`insert into agenda_tag (nome,cor,escopo) values ($1,$2,$3) returning id,nome,cor,escopo`, [nome, cor, escopo])).rows[0];
    res.json({ ok: true, tag: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /api/agenda/tags/:id  { nome?, cor?, escopo?, ativo? }
router.patch('/tags/:id', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const atual = (await query(`select nome, cor from agenda_tag where id=$1`, [id])).rows[0];
    if (!atual) return res.status(404).json({ error: 'Legenda não encontrada' });
    const sets = [], vals = [];
    if (req.body.nome != null) {
      const nome = String(req.body.nome).trim();
      if (!nome) return res.status(400).json({ error: 'Informe o nome da legenda' });
      const dup = (await query(`select 1 from agenda_tag where lower(nome)=lower($1) and id<>$2 and ativo=true`, [nome, id])).rows[0];
      if (dup) return res.status(400).json({ error: 'Já existe outra legenda com esse nome' });
      vals.push(nome); sets.push('nome=$' + vals.length);
    }
    if (req.body.cor != null && /^#[0-9a-fA-F]{6}$/.test(req.body.cor)) { vals.push(req.body.cor); sets.push('cor=$' + vals.length); }
    if (req.body.escopo != null) { vals.push(req.body.escopo === 'P' ? 'P' : 'E'); sets.push('escopo=$' + vals.length); }
    if (req.body.ativo != null) { vals.push(!!req.body.ativo); sets.push('ativo=$' + vals.length); }
    if (!sets.length) return res.status(400).json({ error: 'Nada para alterar' });
    vals.push(id);
    await query(`update agenda_tag set ${sets.join(',')} where id=$${vals.length}`, vals);
    // As contas recorrentes guardam a legenda por nome: acompanham a mudança.
    const novo = (await query(`select nome, cor from agenda_tag where id=$1`, [id])).rows[0];
    await query(`update conta_recorrente set tag_nome=$1, tag_cor=$2 where tag_nome=$3`, [novo.nome, novo.cor, atual.nome]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// lê e valida os campos do formulário de lançamento
function lerCampos(body, fer) {
  const c = {};
  c.tipo = body.tipo === 'P' ? 'P' : 'E';
  c.assunto = String(body.assunto || '').trim();
  c.dt_base = String(body.dt_base || '').slice(0, 10);
  if (!c.assunto) throw new Error('Informe o assunto');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(c.dt_base)) throw new Error('Data inválida');
  c.recorrencia = RECS.includes(body.recorrencia) ? body.recorrencia : 'N';
  c.intervalo = c.recorrencia === 'N' ? 1 : Math.min(999, Math.max(1, parseInt(body.intervalo, 10) || 1));
  c.fim_semana = ['A', 'P'].includes(body.fim_semana) ? body.fim_semana : null;
  c.hora = /^\d{2}:\d{2}$/.test(body.hora || '') ? body.hora : null;
  c.tag_id = body.tag_id ? Number(body.tag_id) : null;
  c.anexo = body.anexo ? String(body.anexo).slice(0, 500) : null;
  c.empresa_id = body.empresa_id ? Number(body.empresa_id) : null;
  const v = (body.valor === '' || body.valor == null) ? null : Number(body.valor);
  c.valor = (v != null && !isNaN(v)) ? v : null;
  c.dt_fim = null; c.n_vezes = null;
  if (c.recorrencia !== 'N') {
    if (body.fim === 'data') {
      const f = String(body.dt_fim || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error('Informe até quando a repetição vai');
      if (f < c.dt_base) throw new Error('A data final da repetição é anterior à data do lançamento');
      c.dt_fim = f;
    } else if (body.fim === 'vezes') {
      const n = parseInt(body.n_vezes, 10);
      if (!n || n < 1) throw new Error('Informe quantas vezes repete');
      c.n_vezes = Math.min(n, 5000);
      c.dt_fim = ymd(enesima(c, c.n_vezes, fer));
    }
  }
  return c;
}
const COLS = ['tipo', 'assunto', 'dt_base', 'hora', 'recorrencia', 'intervalo', 'dt_fim', 'n_vezes', 'fim_semana', 'tag_id', 'anexo', 'empresa_id', 'valor'];
async function insereItem(c, extra) {
  const cols = COLS.concat(Object.keys(extra || {}));
  const vals = COLS.map(k => c[k]).concat(Object.values(extra || {}));
  const r = (await query(`insert into agenda_item (${cols.join(',')}) values (${cols.map((_, i) => '$' + (i + 1)).join(',')}) returning id`, vals)).rows[0];
  return r.id;
}
async function atualizaItem(id, c) {
  const vals = COLS.map(k => c[k]); vals.push(id);
  await query(`update agenda_item set ${COLS.map((k, i) => k + '=$' + (i + 1)).join(',')} where id=$${vals.length}`, vals);
}

// POST /api/agenda  { tipo, assunto, dt_base, hora, recorrencia, intervalo, fim, dt_fim, n_vezes, fim_semana, tag_id, anexo, empresa_id, valor }
router.post('/', exigeLogin, async (req, res) => {
  try {
    let c;
    try { c = lerCampos(req.body, await carregaFeriados()); } catch (e) { return res.status(400).json({ error: e.message }); }
    const id = await insereItem(c, { criado_por: (req.user && req.user.nome) || null });
    res.json({ ok: true, id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /api/agenda/:id  -> edita o lançamento
//   escopo: 'todos' (a série inteira, padrão) | 'este' (só a ocorrência dt_nominal) | 'seguintes' (dt_nominal em diante)
//   dt_nominal / dt_ocorrencia: a ocorrência que foi aberta para editar (nominal e já ajustada)
router.patch('/:id', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const it = (await query(`select * from agenda_item where id=$1 and ativo=true`, [id])).rows[0];
    if (!it) return res.status(404).json({ error: 'Lançamento não encontrado' });
    const fer = await carregaFeriados();
    // edição parcial antiga (ex.: só o valor) continua aceita: completa com o que já está gravado
    const atual = {
      tipo: it.tipo, assunto: it.assunto, dt_base: ymd(parse(it.dt_base)), hora: it.hora, recorrencia: it.recorrencia,
      intervalo: it.intervalo, fim: it.n_vezes ? 'vezes' : (it.dt_fim ? 'data' : 'nunca'), dt_fim: it.dt_fim ? ymd(parse(it.dt_fim)) : null,
      n_vezes: it.n_vezes, fim_semana: it.fim_semana, tag_id: it.tag_id, anexo: it.anexo, empresa_id: it.empresa_id, valor: it.valor
    };
    const body = Object.assign({}, atual, req.body);
    let c;
    try { c = lerCampos(body, fer); } catch (e) { return res.status(400).json({ error: e.message }); }
    const raiz = it.serie_id || it.id;
    const nom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.dt_nominal || '')) ? req.body.dt_nominal : null;
    const oc = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.dt_ocorrencia || '')) ? req.body.dt_ocorrencia : nom;
    let escopo = ['este', 'seguintes'].includes(req.body.escopo) ? req.body.escopo : 'todos';
    if (it.recorrencia === 'N' || !nom) escopo = 'todos';
    if (escopo === 'seguintes' && nom <= ymd(parse(it.dt_base))) escopo = 'todos';

    if (escopo === 'todos') {
      await atualizaItem(id, c);
      return res.json({ ok: true, id });
    }
    const extra = { serie_id: raiz, conta_id: it.conta_id || null, criado_por: it.criado_por || null };
    if (escopo === 'este') {
      // só esta ocorrência: pula ela na série e cria um lançamento avulso no lugar
      c.recorrencia = 'N'; c.intervalo = 1; c.dt_fim = null; c.n_vezes = null;
      await query(`insert into agenda_excecao (item_id, dt_nominal) values ($1,$2) on conflict do nothing`, [id, nom]);
      const novo = await insereItem(c, extra);
      const novaDt = ymd(ajustaFimSemana(parse(c.dt_base), c.fim_semana, fer));
      await query(`update agenda_concluido set item_id=$1, dt_ocorrencia=$2 where item_id=$3 and dt_ocorrencia=$4`, [novo, novaDt, id, oc]);
      await query(`update agenda_anexo set item_id=$1, dt_ocorrencia=$2 where item_id=$3 and dt_ocorrencia=$4`, [novo, novaDt, id, oc]);
      return res.json({ ok: true, id: novo });
    }
    // este e os seguintes: a série antiga termina na véspera e começa uma nova a partir daqui
    const nomD = parse(nom);
    if (c.recorrencia !== 'N' && body.fim === 'vezes' && it.n_vezes && Number(req.body.n_vezes) === it.n_vezes &&
        c.recorrencia === it.recorrencia && c.intervalo === (it.intervalo || 1)) {
      // manteve "após N vezes" sem mexer na repetição: a série nova só completa o que faltava
      const restam = Math.max(1, it.n_vezes - contaAntes(it, nomD, fer));
      c.n_vezes = restam; c.dt_fim = ymd(enesima(c, restam, fer));
    }
    await query(`update agenda_item set dt_fim=$1, n_vezes=null where id=$2`, [ymd(addDays(nomD, -1)), id]);
    const novo = await insereItem(c, extra);
    await query(`update agenda_concluido set item_id=$1 where item_id=$2 and dt_ocorrencia>=$3`, [novo, id, oc]);
    await query(`update agenda_anexo set item_id=$1 where item_id=$2 and dt_ocorrencia>=$3`, [novo, id, oc]);
    await query(`update agenda_excecao set item_id=$1 where item_id=$2 and dt_nominal>=$3`, [novo, id, nom]);
    res.json({ ok: true, id: novo });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/agenda/:id/ticar  { dt, concluido }  -> marca/desmarca a ocorrência de um pagamento
router.post('/:id/ticar', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const dt = String(req.body.dt || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dt)) return res.status(400).json({ error: 'Data inválida' });
    if (req.body.concluido === false) {
      await query(`delete from agenda_concluido where item_id=$1 and dt_ocorrencia=$2`, [id, dt]);
    } else {
      await query(`insert into agenda_concluido (item_id,dt_ocorrencia) values ($1,$2) on conflict do nothing`, [id, dt]);
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Anexos do lançamento (Google Drive: "Negocial — Sistema/Agenda/AAAA-MM/DD") =====
function dtValida(s) { s = String(s || '').slice(0, 10); return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null; }
function anexoOut(a) {
  return { id: a.id, item_id: a.item_id, dt: ymd(parse(a.dt_ocorrencia)), nome: a.nome, mime: a.mime,
    tamanho: a.tamanho != null ? Number(a.tamanho) : null, link: a.link, criado_por: a.criado_por, criado_em: a.criado_em };
}
async function pastaAgendaDia(dt) {
  const { root } = await google.ensureTree();
  const ag = await google.ensureFolder('Agenda', root.id);
  const mes = await google.ensureFolder(dt.slice(0, 7), ag.id);
  return google.ensureFolder(dt.slice(8, 10), mes.id);
}

// GET /api/agenda/:id/anexos?dt=YYYY-MM-DD -> anexos daquele dia do lançamento
router.get('/:id/anexos', exigeLogin, async (req, res) => {
  try {
    const dt = dtValida(req.query.dt);
    if (!dt) return res.status(400).json({ error: 'Data inválida' });
    const rows = (await query(`select * from agenda_anexo where item_id=$1 and dt_ocorrencia=$2 and excluido_em is null order by criado_em`,
      [Number(req.params.id), dt])).rows;
    let conectado = true;
    try { await google.accessToken(); } catch (e) { conectado = false; }
    res.json({ conectado, anexos: rows.map(anexoOut) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/agenda/:id/anexos?dt=&nome=  (corpo = bytes do arquivo) -> sobe ao Drive e vincula ao lançamento
router.post('/:id/anexos', exigeLogin, express.raw({ type: () => true, limit: '26mb' }), async (req, res) => {
  try {
    const id = Number(req.params.id);
    const dt = dtValida(req.query.dt);
    if (!dt) return res.status(400).json({ error: 'Data inválida' });
    if (!req.body || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio' });
    const it = (await query(`select id from agenda_item where id=$1 and ativo=true`, [id])).rows[0];
    if (!it) return res.status(404).json({ error: 'Lançamento não encontrado' });
    const nome = String(req.query.nome || 'anexo').replace(/[\\/]/g, '-').slice(0, 200) || 'anexo';
    const mime = String(req.headers['content-type'] || 'application/octet-stream').slice(0, 120);
    let pasta;
    try { pasta = await pastaAgendaDia(dt); }
    catch (e) { return res.status(503).json({ error: 'O Google Drive não está conectado. Conecte em UTILITÁRIOS e tente de novo.', detalhe: String(e.message || e) }); }
    const f = await google.uploadNaPasta(pasta.id, req.body, nome, mime);
    const a = (await query(`insert into agenda_anexo (item_id,dt_ocorrencia,drive_id,nome,mime,tamanho,link,criado_por)
                            values ($1,$2,$3,$4,$5,$6,$7,$8) returning *`,
      [id, dt, f.id, f.name || nome, mime, req.body.length, f.link, (req.user && req.user.nome) || null])).rows[0];
    res.json({ ok: true, anexo: anexoOut(a) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/agenda/anexos/:anexoId/arquivo -> devolve o arquivo (para ver no navegador, sem depender da conta do Drive)
router.get('/anexos/:anexoId/arquivo', exigeLogin, async (req, res) => {
  try {
    const a = (await query(`select * from agenda_anexo where id=$1 and excluido_em is null`, [Number(req.params.anexoId)])).rows[0];
    if (!a) return res.status(404).json({ error: 'Anexo não encontrado' });
    const tok = await google.accessToken();
    const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(a.drive_id) + '?alt=media',
      { headers: { Authorization: 'Bearer ' + tok } });
    if (!r.ok) return res.status(r.status === 404 ? 404 : 502).json({ error: r.status === 404 ? 'O arquivo não está mais no Drive (foi apagado lá?)' : 'Falha ao buscar no Drive (' + r.status + ')' });
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', a.mime || r.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Disposition', 'inline; filename*=UTF-8\'\'' + encodeURIComponent(a.nome));
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buf);
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// DELETE /api/agenda/anexos/:anexoId -> tira do lançamento e manda o arquivo para a lixeira do Drive (recuperável por 30 dias)
router.delete('/anexos/:anexoId', exigeLogin, async (req, res) => {
  try {
    const a = (await query(`update agenda_anexo set excluido_em=now(), excluido_por=$2 where id=$1 and excluido_em is null returning *`,
      [Number(req.params.anexoId), (req.user && req.user.nome) || null])).rows[0];
    if (!a) return res.status(404).json({ error: 'Anexo não encontrado' });
    let lixeira = false;
    try {
      const tok = await google.accessToken();
      const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(a.drive_id), {
        method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify({ trashed: true })
      });
      lixeira = r.ok;
    } catch (e) { /* fica só desvinculado */ }
    res.json({ ok: true, lixeira });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// DELETE /api/agenda/:id?escopo=este|seguintes|todos&dt_nominal=  -> some com o lançamento (soft)
router.delete('/:id', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const it = (await query(`select * from agenda_item where id=$1`, [id])).rows[0];
    if (!it) return res.status(404).json({ error: 'Lançamento não encontrado' });
    const nom = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.dt_nominal || '')) ? req.query.dt_nominal : null;
    let escopo = ['este', 'seguintes'].includes(req.query.escopo) ? req.query.escopo : 'todos';
    if (it.recorrencia === 'N' || !nom) escopo = 'item';
    const raiz = it.serie_id || it.id;
    if (escopo === 'item') {
      await query(`update agenda_item set ativo=false where id=$1`, [id]);
    } else if (escopo === 'este') {
      await query(`insert into agenda_excecao (item_id, dt_nominal) values ($1,$2) on conflict do nothing`, [id, nom]);
    } else if (escopo === 'seguintes') {
      if (nom <= ymd(parse(it.dt_base))) await query(`update agenda_item set ativo=false where id=$1`, [id]);
      else await query(`update agenda_item set dt_fim=$1, n_vezes=null where id=$2`, [ymd(addDays(parse(nom), -1)), id]);
      // pedaços da mesma série que começam depois também saem
      await query(`update agenda_item set ativo=false where (id=$1 or serie_id=$1) and id<>$2 and dt_base>=$3`, [raiz, id, nom]);
    } else {
      await query(`update agenda_item set ativo=false where id=$1 or serie_id=$1`, [raiz]);
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Contas recorrentes + preenchimento anual da agenda (Betina) =====
function lastDay(ano, mes) { return new Date(Date.UTC(ano, mes, 0)).getUTCDate(); } // mes 1..12
function mkDate(ano, mes, dia) { return new Date(Date.UTC(ano, mes - 1, Math.min(dia, lastDay(ano, mes)))); }
function ehFimDeSemana(d) { const w = d.getUTCDay(); return w === 0 || w === 6; }
function ehUtil(d, fer) { return !ehFimDeSemana(d) && !fer.has(ymd(d)); }
function antecipaUtil(d, fer) { let x = new Date(d), g = 0; while (!ehUtil(x, fer) && g++ < 90) x = addDays(x, -1); return x; }
function nDiasUteisApos(d, n, fer) { let x = new Date(d), c = 0, g = 0; while (c < n && g++ < 180) { x = addDays(x, 1); if (ehUtil(x, fer)) c++; } return x; }

// Acha (ou cria) a tag da agenda com a legenda+cor de uma conta recorrente.
async function resolveTagConta(nome, cor) {
  const nm = (nome || 'Pagamentos').trim() || 'Pagamentos';
  const cr = /^#[0-9a-fA-F]{6}$/.test(cor || '') ? cor : '#F5C518';
  let row = (await query(`select id from agenda_tag where nome=$1 order by ativo desc, id limit 1`, [nm])).rows[0];
  if (row) { await query(`update agenda_tag set cor=$1, ativo=true where id=$2`, [cr, row.id]); }
  else { row = (await query(`insert into agenda_tag (nome,cor,escopo) values ($1,$2,'E') returning id`, [nm, cr])).rows[0]; }
  return row.id;
}

router.get('/contas', exigeLogin, async (req, res) => {
  try { const rows = (await query(`select * from conta_recorrente order by ordem, id`)).rows; res.json({ contas: rows }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
router.post('/contas', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.body.nome || '').trim(); if (!nome) return res.status(400).json({ error: 'Informe o nome' });
    const regra = ['dia', 'ultimo_util', 'iof'].includes(req.body.regra) ? req.body.regra : 'dia';
    const dia = regra === 'dia' ? Math.min(31, Math.max(1, Number(req.body.dia) || 1)) : null;
    const vp = (req.body.valor_padrao === '' || req.body.valor_padrao == null) ? null : Number(req.body.valor_padrao);
    const tagNome = String(req.body.tag_nome || 'Pagamentos').trim() || 'Pagamentos';
    const tagCor = /^#[0-9a-fA-F]{6}$/.test(req.body.tag_cor || '') ? req.body.tag_cor : '#F5C518';
    const r = (await query(`insert into conta_recorrente (nome,regra,dia,pessoal,valor_padrao,ordem,tag_nome,tag_cor) values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
      [nome, regra, dia, !!req.body.pessoal, (vp != null && !isNaN(vp)) ? vp : null, Number(req.body.ordem) || 999, tagNome, tagCor])).rows[0];
    res.json({ ok: true, id: r.id });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
router.patch('/contas/:id', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id); const sets = [], vals = [];
    const c = (k, v) => { vals.push(v); sets.push(k + '=$' + vals.length); };
    if (req.body.nome != null) c('nome', String(req.body.nome).trim());
    if (req.body.regra != null) c('regra', ['dia', 'ultimo_util', 'iof'].includes(req.body.regra) ? req.body.regra : 'dia');
    if (req.body.dia !== undefined) c('dia', req.body.dia ? Math.min(31, Math.max(1, Number(req.body.dia))) : null);
    if (req.body.pessoal !== undefined) c('pessoal', !!req.body.pessoal);
    if (req.body.valor_padrao !== undefined) { const v = (req.body.valor_padrao === '' || req.body.valor_padrao == null) ? null : Number(req.body.valor_padrao); c('valor_padrao', (v != null && !isNaN(v)) ? v : null); }
    if (req.body.ativo !== undefined) c('ativo', !!req.body.ativo);
    if (req.body.ordem !== undefined) c('ordem', Number(req.body.ordem) || 0);
    if (req.body.tag_nome !== undefined) c('tag_nome', String(req.body.tag_nome || 'Pagamentos').trim() || 'Pagamentos');
    if (req.body.tag_cor !== undefined) c('tag_cor', /^#[0-9a-fA-F]{6}$/.test(req.body.tag_cor || '') ? req.body.tag_cor : '#F5C518');
    if (!sets.length) return res.status(400).json({ error: 'Nada para alterar' });
    vals.push(id); await query(`update conta_recorrente set ${sets.join(',')} where id=$${vals.length}`, vals);
    // Mudou a legenda/cor: os lançamentos já feitos desta conta passam a mostrar a nova legenda.
    if (req.body.tag_nome !== undefined || req.body.tag_cor !== undefined) {
      const c = (await query(`select tag_nome, tag_cor from conta_recorrente where id=$1`, [id])).rows[0];
      if (c) {
        const tagId = await resolveTagConta(c.tag_nome, c.tag_cor);
        await query(`update agenda_item set tag_id=$1 where conta_id=$2 and tag_id is distinct from $1`, [tagId, id]);
      }
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});
router.delete('/contas/:id', exigeLogin, async (req, res) => {
  try { await query(`delete from conta_recorrente where id=$1`, [Number(req.params.id)]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /api/agenda/gerar-ano { ano, meses?:[1..12] } -> materializa os pagamentos recorrentes do ano
router.post('/gerar-ano', exigeLogin, async (req, res) => {
  try {
    const ano = Number(req.body.ano); if (!ano || ano < 2020 || ano > 2100) return res.status(400).json({ error: 'Ano inválido' });
    const meses = (Array.isArray(req.body.meses) && req.body.meses.length)
      ? req.body.meses.map(Number).filter(m => m >= 1 && m <= 12) : [1,2,3,4,5,6,7,8,9,10,11,12];
    const fer = new Set((await query(`select to_char(data,'YYYY-MM-DD') as d from feriado where extract(year from data) in ($1,$2)`, [ano, ano + 1])).rows.map(r => r.d));
    // resolve (acha ou cria) a tag da agenda pela legenda+cor de cada conta
    const tagCache = {};
    const resolveTag = async (nome, cor) => {
      const key = (nome || '') + '|' + (cor || '');
      if (tagCache[key]) return tagCache[key];
      tagCache[key] = await resolveTagConta(nome, cor); return tagCache[key];
    };
    const contas = (await query(`select * from conta_recorrente where ativo=true order by ordem, id`)).rows;
    const existentes = new Set((await query(
      `select assunto, to_char(date_trunc('month',dt_base),'YYYY-MM') as ym from agenda_item
        where ativo=true and extract(year from dt_base) in ($1,$2)`, [ano, ano + 1])).rows.map(r => r.assunto + '|' + r.ym));
    let inseridos = 0, pulados = 0;
    const lancar = async (nome, due, conta) => {
      const ym = ymd(due).slice(0, 7);
      if (existentes.has(nome + '|' + ym)) { pulados++; return; }
      const tagId = await resolveTag(conta.tag_nome, conta.tag_cor);
      await query(`insert into agenda_item (tipo,assunto,dt_base,recorrencia,tag_id,empresa_id,criado_por,valor,conta_id)
                   values ('P',$1,$2,'N',$3,null,'Betina',$4,$5)`,
        [nome, ymd(due), tagId, conta.valor_padrao != null ? conta.valor_padrao : null, conta.id]);
      existentes.add(nome + '|' + ym); inseridos++;
    };
    for (const mes of meses) {
      for (const c of contas) {
        if (c.regra === 'dia') {
          await lancar(c.nome, antecipaUtil(mkDate(ano, mes, c.dia || 1), fer), c);
        } else if (c.regra === 'ultimo_util') {
          await lancar(c.nome, antecipaUtil(mkDate(ano, mes, lastDay(ano, mes)), fer), c);
        } else if (c.regra === 'iof') {
          // IOF é pago no 3º dia útil após cada decêndio. Para o mês alvo, geramos os
          // pagamentos que CAEM nele: o 3º decêndio do mês anterior (paga no início deste
          // mês) + o 1º e o 2º deste mês. O 3º deste mês paga no mês seguinte (gerado quando
          // o próximo mês for preenchido). Rótulo leva a competência do decêndio.
          const pMes = mes === 1 ? 12 : mes - 1, pAno = mes === 1 ? ano - 1 : ano;
          const mm = String(mes).padStart(2, '0'), pmm = String(pMes).padStart(2, '0');
          const alvos = [
            { close: mkDate(pAno, pMes, lastDay(pAno, pMes)), rot: '3º decêndio ' + pmm + '/' + pAno },
            { close: mkDate(ano, mes, 10), rot: '1º decêndio ' + mm + '/' + ano },
            { close: mkDate(ano, mes, 20), rot: '2º decêndio ' + mm + '/' + ano },
          ];
          for (const a of alvos) {
            const due = nDiasUteisApos(a.close, 3, fer);
            if ((due.getUTCMonth() + 1) === mes && due.getUTCFullYear() === ano) {
              await lancar(c.nome + ' — ' + a.rot, due, c);
            }
          }
        }
      }
    }
    res.json({ ok: true, ano, meses, inseridos, pulados });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

module.exports = router;
