'use strict';
// Conciliação bancária do Ubaldo (modelo NF 03) com etapa de DÚVIDAS.
//
//  GET  /api/conciliacao/estado                 -> Banco de Saldo atual, conciliação aberta, regras
//  POST /api/conciliacao/importar-banco         -> {nome, xlsx(base64)} planilha Banco de Saldo do Leo (estado inicial)
//  POST /api/conciliacao/analisar               -> {de, ate, nome, pdf(base64), refazer?} lê o extrato e levanta as dúvidas
//  POST /api/conciliacao/:id/responder          -> {respostas:{id:{...}}} grava respostas e devolve as dúvidas que restam
//  GET  /api/conciliacao/:id/duvidas.pdf        -> PDF das dúvidas para imprimir/responder
//  POST /api/conciliacao/:id/fechar             -> sem dúvidas: gera os 3 arquivos, salva no Drive, grava o Banco de Saldo
//  GET  /api/conciliacao/:id/arquivo/:qual      -> baixa fichas|banco|conferencia (regerados do fechamento)
//  DELETE /api/conciliacao/regras/:chave        -> esquece uma resposta lembrada
const express = require('express');
const { query } = require('../db');
const { exigeDiretoria } = require('../auth');
const { parseExtrato } = require('../conciliacao/parser');
const { parseItau } = require('../conciliacao/itau');
const { consertaPdf } = require('../conciliacao/pdfrepair');
const pdfParse = require('pdf-parse');
const motor = require('../conciliacao/motor');
const banco = require('../conciliacao/banco');
const { gerarFichasDocx } = require('../conciliacao/fichas');
const { gerarBancoSaldo, gerarConferencia } = require('../conciliacao/planilhas');
const { htmlsParaPdf } = require('../pdf_html');
const google = require('./google');
const router = express.Router();
router.use(exigeDiretoria);

// Drive: Negocial — Sistema › Impostos e conciliação › Conciliação bancária › <período>
const PASTA_DRIVE = 'Conciliação bancária';
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const quem = (req) => (req.user && req.user.nome) || null;
const d10 = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
const brData = (iso) => iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '';
const moeda = (v) => (+v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function mesExtenso(m) { return MESES[+m.slice(5, 7) - 1] + '/' + m.slice(0, 4); }
function addDias(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

const ORDEM_BANCO = { Bradesco: 0, 'Itaú': 1 };
// Banco de Saldo vigente ANTES do período (último fechamento/importação que termina antes de `de`)
async function bancoAntes(de) {
  return (await query(`select id, mes_ref, de, ate, status, banco from conciliacao
     where status in ('fechada','importada') and ate < $1::date order by ate desc, id desc limit 1`, [de])).rows[0] || null;
}
async function ultimaFechada() {
  return (await query(`select id, mes_ref, de, ate, status, banco, arquivos from conciliacao
     where status in ('fechada','importada') order by ate desc, id desc limit 1`)).rows[0] || null;
}
// fichas já numeradas no mesmo mês, em conciliações anteriores (a numeração continua)
async function seqInicial(mesRef, de) {
  const r = (await query(`select coalesce(sum(jsonb_array_length(resultado->'fichas')),0)::int as n from conciliacao
     where status='fechada' and mes_ref=$1 and ate < $2::date`, [mesRef, de])).rows[0];
  return r ? r.n : 0;
}
// lê um extrato (Bradesco ou Itaú, reconhecido pelo conteúdo) e marca o banco em cada lançamento
async function leExtrato(nome, buf) {
  buf = consertaPdf(buf); // extrato do Bradesco às vezes vem com dois PDFs colados
  let txt = '';
  try { txt = (await pdfParse(new Uint8Array(buf))).text || ''; } catch (e) { /* segue pelo nome */ }
  const itau = /ita[uú]\s*unibanco|itau\.com\.br|Lançamentos do período/i.test(txt) || (/ita[uú]/i.test(nome || '') && !/bradesco/i.test(txt));
  if (itau) return { banco: 'Itaú', ...(await parseItau(buf)) };
  const r = await parseExtrato(buf);
  r.lancamentos.forEach(l => { l.banco = 'Bradesco'; });
  return { banco: 'Bradesco', ...r };
}
const isoBR = (d) => { const p = (d || '').split('/'); return p[2] + '-' + p[1] + '-' + p[0]; };
// junta os extratos na ordem do Leo: dia a dia, Bradesco do dia e depois Itaú do dia
function juntaLancamentos(listas) {
  const todos = [];
  listas.forEach(L => L.forEach((l, i) => todos.push({ l, i })));
  todos.sort((a, b) => { const da = isoBR(a.l.data), db = isoBR(b.l.data);
    if (da !== db) return da < db ? -1 : 1;
    const ba = ORDEM_BANCO[a.l.banco] || 0, bb = ORDEM_BANCO[b.l.banco] || 0;
    return ba !== bb ? ba - bb : a.i - b.i; });
  return todos.map(t => t.l);
}
function nomePeriodo(c) { const de = d10(c.de), ate = d10(c.ate); return de.slice(8, 10) + ' a ' + ate.slice(8, 10) + '-' + ate.slice(5, 7) + '-' + ate.slice(0, 4); }
async function regras() {
  return (await query('select chave, favorecido, tipo, descricao, clientes from conc_regra order by favorecido')).rows;
}
async function cedentes() {
  return (await query(`select distinct nome from pessoa where eh_cedente and nome is not null`)).rows.map(r => r.nome);
}
// borderôs da Negocial no período (a conta Bradesco é da Negocial; NF fica fora).
// Recompra NÃO entra no saldo (pedido do Leo, 11/12): DED = só pendências descontadas.
async function borderosPeriodo(de, ate) {
  const rows = (await query(
    `select b.numero, b.dt_movimentacao::text as data, p.nome as cliente,
            coalesce(b.valor_liquido,0) - coalesce(b.valor_recompra,0) - coalesce(b.valor_pendencias,0) as liquido,
            coalesce(b.valor_pendencias,0) as ded
       from bordero b left join pessoa p on p.id = b.cedente_id
      where b.empresa_id = 1 and not coalesce(b.simulacao,false) and coalesce(b.situacao,'') <> 'C'
        and b.dt_movimentacao between $1::date and $2::date
      order by b.dt_movimentacao, b.numero`, [de, ate])).rows;
  return rows.map(r => ({ num: String(r.numero), data: d10(r.data), cliente: r.cliente || '', liquido: +r.liquido, ded: +r.ded }));
}

async function roda(c) {
  const de = d10(c.de), ate = d10(c.ate);
  const base = await bancoAntes(de);
  if (!base) throw Object.assign(new Error('Importe antes o Banco de Saldo (planilha) do mês anterior.'), { status: 409 });
  const lanc = (c.lancamentos || []).filter(l => { const p = (l.data || '').split('/'); const iso = p[2] + '-' + p[1] + '-' + p[0]; return iso >= de && iso <= ate; });
  const res = motor.processa({
    lancamentos: lanc, borderos: await borderosPeriodo(de, ate), poolInicial: banco.poolDe(base.banco),
    clientes: await cedentes(), regras: await regras(), respostas: c.respostas || {},
    mesRef: c.mes_ref, periodoInicio: de, seqInicial: await seqInicial(c.mes_ref, de),
  });
  res.saldoInicial = banco.disponivel(base.banco);
  res.base = base;
  return res;
}
function resumo(c, res) {
  const cont = {}; res.fichas.forEach(f => { cont[f.categoria] = (cont[f.categoria] || 0) + 1; });
  return {
    id: c.id, mes_ref: c.mes_ref, de: d10(c.de), ate: d10(c.ate), status: c.status, extrato_nome: c.extrato_nome,
    duvidas: res.duvidas, fichas: res.fichas.length, categorias: cont,
    saldoInicial: res.saldoInicial, saldoFinal: res.saldoFinal, semPagamento: res.semPagamento.length,
    socios: res.socios.reduce((s, x) => s + x.valor, 0), arquivos: c.arquivos || null,
  };
}

router.get('/estado', async (req, res) => {
  try {
    const ult = await ultimaFechada();
    const aberta = (await query(`select id, mes_ref, de, ate, status, extrato_nome from conciliacao where status='aberta' order by criado_em desc limit 1`)).rows[0];
    res.json({
      banco: ult ? { id: ult.id, mes_ref: ult.mes_ref, status: ult.status, ate: d10(ult.ate), proxDe: addDias(d10(ult.ate), 1),
        disponivel: banco.disponivel(ult.banco), borderos: ult.banco.borderos.length, arquivos: ult.arquivos } : null,
      aberta: aberta ? { id: aberta.id, mes_ref: aberta.mes_ref, de: d10(aberta.de), ate: d10(aberta.ate), extrato_nome: aberta.extrato_nome } : null,
      regras: await regras(),
      cedentes: (await cedentes()).sort(),
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/importar-banco', async (req, res) => {
  try {
    const buf = Buffer.from(String(req.body.xlsx || ''), 'base64');
    if (!buf.length) return res.status(400).json({ error: 'Anexe a planilha Banco de Saldo (.xlsx)' });
    const b = await banco.lerBancoXlsx(buf);
    const mes = banco.ultimoMes(b);
    const ja = (await query(`select 1 from conciliacao where status='fechada' limit 1`)).rows[0];
    if (ja) return res.status(409).json({ error: 'Já existe conciliação fechada no sistema. A planilha só serve como ponto de partida.' });
    await query(`delete from conciliacao where status='importada'`);
    await query(`insert into conciliacao (mes_ref, ate, status, extrato_nome, banco, criado_por)
       values ($1, (to_date($1 || '-01','YYYY-MM-DD') + interval '1 month - 1 day')::date, 'importada', $2, $3, $4)`,
      [mes, req.body.nome || 'Banco de Saldo.xlsx', JSON.stringify(b), quem(req)]);
    res.json({ ok: true, mes_ref: mes, borderos: b.borderos.length, utilizacoes: b.utilizacoes.length, disponivel: banco.disponivel(b) });
  } catch (e) { res.status(400).json({ error: 'Não consegui ler a planilha: ' + e.message }); }
});

router.post('/analisar', async (req, res) => {
  try {
    const { de, ate } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(de || '') || !/^\d{4}-\d{2}-\d{2}$/.test(ate || '') || de > ate) return res.status(400).json({ error: 'Período inválido' });
    if (de.slice(0, 7) !== ate.slice(0, 7)) return res.status(400).json({ error: 'Use datas do mesmo mês (a numeração das fichas é mensal).' });
    const mes = de.slice(0, 7);
    let arqs = Array.isArray(req.body.extratos) ? req.body.extratos : [];
    if (!arqs.length && req.body.pdf) arqs = [{ nome: req.body.nome, pdf: req.body.pdf }];
    arqs = arqs.map(a => ({ nome: a.nome || 'extrato.pdf', buf: Buffer.from(String(a.pdf || ''), 'base64') })).filter(a => a.buf.length);
    if (!arqs.length) return res.status(400).json({ error: 'Anexe os extratos (PDF) do Bradesco e do Itaú' });
    // sequência: o período começa no dia seguinte à última conciliação fechada
    const ult = await ultimaFechada();
    if (!ult) return res.status(409).json({ error: 'Importe antes o Banco de Saldo (planilha) do mês anterior.' });
    const prox = addDias(d10(ult.ate), 1);
    if (de !== prox) {
      const refaz = ult.status === 'fechada' && de === d10(ult.de);
      if (!refaz) return res.status(409).json({ error: `A última conciliação vai até ${brData(d10(ult.ate))}. Esta precisa começar em ${brData(prox)}.` });
      if (!req.body.refazer) return res.status(409).json({ error: `O período de ${brData(d10(ult.de))} a ${brData(d10(ult.ate))} já está fechado. Para refazer, confirme.`, podeRefazer: true });
    }
    const lidos = [];
    for (const a of arqs) {
      let ext;
      try { ext = await leExtrato(a.nome, a.buf); } catch (e) { return res.status(400).json({ error: `Não consegui ler ${a.nome}: ${e.message}` }); }
      if (!ext.lancamentos || !ext.lancamentos.length) return res.status(400).json({ error: `Nenhum lançamento encontrado em ${a.nome}. É extrato do Bradesco ou do Itaú?` });
      lidos.push({ nome: a.nome, banco: ext.banco, lancamentos: ext.lancamentos, b64: consertaPdf(a.buf).toString('base64') });
    }
    const bancos = lidos.map(l => l.banco);
    if (new Set(bancos).size !== bancos.length) return res.status(400).json({ error: 'Anexou dois extratos do mesmo banco. Mande um do Bradesco e um do Itaú.' });
    const lanc = juntaLancamentos(lidos.map(l => l.lancamentos));
    const nomes = lidos.map(l => l.banco + ': ' + l.nome).join(' · ');
    const extratos = lidos.map(l => ({ nome: l.nome, banco: l.banco, b64: l.b64 }));
    // uma conciliação aberta por vez; reaproveita as respostas se for o mesmo período
    const ab = (await query(`select id, de from conciliacao where status='aberta' order by id desc limit 1`)).rows[0];
    let c;
    if (ab) {
      c = (await query(`update conciliacao set mes_ref=$1, de=$2, ate=$3, extrato_nome=$4, lancamentos=$5, extratos=$6, criado_por=$7, criado_em=now(),
           respostas = case when de = $2::date then respostas else '{}'::jsonb end where id=$8 returning *`,
        [mes, de, ate, nomes, JSON.stringify(lanc), JSON.stringify(extratos), quem(req), ab.id])).rows[0];
    } else {
      c = (await query(`insert into conciliacao (mes_ref, de, ate, status, extrato_nome, lancamentos, extratos, criado_por) values ($1,$2,$3,'aberta',$4,$5,$6,$7) returning *`,
        [mes, de, ate, nomes, JSON.stringify(lanc), JSON.stringify(extratos), quem(req)])).rows[0];
    }
    const r = await roda(c);
    res.json(resumo(c, r));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function carrega(id) {
  const c = (await query('select * from conciliacao where id=$1', [id])).rows[0];
  if (!c) throw Object.assign(new Error('Conciliação não encontrada'), { status: 404 });
  return c;
}

router.get('/:id(\\d+)', async (req, res) => {
  try { const c = await carrega(+req.params.id); res.json(resumo(c, await roda(c))); }
  catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.post('/:id(\\d+)/responder', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    if (c.status !== 'aberta') return res.status(409).json({ error: 'Esta conciliação não está aberta.' });
    const novas = req.body.respostas || {};
    const resp = { ...(c.respostas || {}) };
    let mudouOutra = false;
    for (const [id, r] of Object.entries(novas)) {
      // só respostas de favorecido/borderô mudam quais borderôs ficaram sem pagamento
      const afeta = id.startsWith('F:') || id.startsWith('B:');
      if (!r) { delete resp[id]; mudouOutra = mudouOutra || afeta; continue; }
      resp[id] = r;
      if (afeta) mudouOutra = true;
      // "lembrar": vira regra para os próximos meses
      if (r.lembrar && r.chave) {
        if (id.startsWith('F:')) {
          const tipo = r.acao;
          if (['despesa', 'saldo', 'ignorar', 'cliente'].includes(tipo)) {
            await query(`insert into conc_regra (chave, favorecido, tipo, descricao, clientes, criado_por) values ($1,$2,$3,$4,$5,$6)
               on conflict (chave) do update set favorecido=excluded.favorecido, tipo=excluded.tipo, descricao=excluded.descricao, clientes=excluded.clientes`,
              [r.chave, r.favorecido || r.chave, tipo, tipo === 'despesa' ? String(r.descricao || '').toUpperCase() : null,
               JSON.stringify(tipo === 'cliente' && r.cliente ? [r.cliente] : []), quem(req)]);
          }
        } else if (id.startsWith('B:') && r.cliente) {
          const ex = (await query('select tipo, clientes from conc_regra where chave=$1', [r.chave])).rows[0];
          const cl = new Set(ex && ex.tipo === 'cliente' ? ex.clientes : []); cl.add(r.cliente);
          if (!ex || ex.tipo === 'cliente') await query(`insert into conc_regra (chave, favorecido, tipo, clientes, criado_por) values ($1,$2,'cliente',$3,$4)
             on conflict (chave) do update set tipo='cliente', clientes=excluded.clientes`, [r.chave, r.favorecido || r.chave, JSON.stringify([...cl]), quem(req)]);
        }
      }
    }
    // mudou outra resposta: a lista de borderôs sem pagamento pode mudar, pergunta de novo
    if (mudouOutra && !('X' in novas)) delete resp.X;
    const c2 = (await query('update conciliacao set respostas=$1 where id=$2 returning *', [JSON.stringify(resp), c.id])).rows[0];
    res.json(resumo(c2, await roda(c2)));
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

function htmlDuvidas(c, r) {
  const linhas = r.duvidas.map((d, i) => {
    let corpo = '';
    if (d.tipo === 'F') {
      corpo += '<div class="det">Pagamentos: ' + d.lancamentos.map(l => brData(l.data) + ' · R$ ' + moeda(l.valor) + (l.banco ? ' · ' + l.banco : '')).join(' &nbsp;|&nbsp; ') + '</div>';
      if (d.sugestoes && d.sugestoes.length) corpo += '<div class="det">Borderôs do mesmo dia que podem ser deste pagamento: ' + d.sugestoes.map(b => b.num + ' (' + esc(b.cliente) + ')').join(', ') + '</div>';
      corpo += d.opcoes.map(o => '<div class="op">☐ ' + esc(o.rotulo) + (o.pedeCliente ? ': ______________________________' : o.pedeDescricao ? ': ______________________________' : '') + '</div>').join('');
      corpo += '<div class="op small">☐ Lembrar esta resposta nos próximos meses</div>';
    } else if (d.tipo === 'X') {
      corpo += '<table><tr><th>Borderô</th><th>Data</th><th>Cliente</th><th>Líquido + DED</th><th>Foi para o saldo</th><th>Pago por outra conta (R$)</th></tr>' +
        d.borderos.map(b => `<tr><td>${b.num}</td><td>${brData(b.data)}</td><td>${esc(b.cliente)}</td><td class="n">${moeda(b.liquido + b.ded)}</td><td class="c">☐</td><td></td></tr>`).join('') + '</table>';
    } else {
      corpo += '<div class="det">' + brData(d.data) + ' · R$ ' + moeda(d.valor) + ' · ' + esc(d.favorecido) + (d.banco ? ' · ' + d.banco : '') + '</div>';
      corpo += d.opcoes.map(o => '<div class="op">☐ ' + esc(o.rotulo) + (o.pedeDescricao ? ': ______________________________' : '') + '</div>').join('');
    }
    return `<div class="q"><div class="t"><b>${i + 1}.</b> ${esc(d.pergunta)}</div>${corpo}</div>`;
  }).join('');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    @page{size:A4;margin:14mm} body{font-family:Arial,sans-serif;font-size:11.5px;color:#111}
    .top{border:2px solid #111;border-left:8px solid #f2c200;padding:10px 14px;margin-bottom:14px}
    .top h1{font-size:16px;margin:0 0 4px} .top div{color:#444}
    .q{border:1px solid #bbb;border-left:4px solid #f2c200;border-radius:6px;padding:9px 12px;margin-bottom:9px;page-break-inside:avoid}
    .t{margin-bottom:5px} .det{color:#444;margin:3px 0} .op{margin:3px 0 3px 10px} .small{color:#555;font-size:10.5px}
    table{border-collapse:collapse;width:100%;margin-top:4px} th,td{border:1px solid #bbb;padding:3px 6px;font-size:10.5px} th{background:#f6f6f6;text-align:left}
    .n{text-align:right} .c{text-align:center}
  </style></head><body>
  <div class="top"><h1>Conciliação bancária · Dúvidas para responder</h1>
  <div>Negocial Factoring · ${brData(d10(c.de))} a ${brData(d10(c.ate))} · ${esc(c.extrato_nome || '')}</div>
  <div>${r.duvidas.length} dúvida(s). Responda no sistema (Ubaldo › Conciliação bancária) para fechar a conciliação e gerar os 3 arquivos.</div></div>
  ${linhas || '<p>Nenhuma dúvida: a conciliação já pode ser fechada.</p>'}
  </body></html>`;
}

router.get('/:id(\\d+)/duvidas.pdf', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    const r = await roda(c);
    const [pdf] = await htmlsParaPdf([{ nome: 'duvidas', html: htmlDuvidas(c, r) }]);
    res.set('Content-Type', 'application/pdf');
    res.set('Content-Disposition', `inline; filename="Duvidas conciliacao ${c.mes_ref}.pdf"`);
    res.send(pdf.buffer);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

async function arquivos(c, r, bancoNovo) {
  const fichas = await gerarFichasDocx(r.fichas);
  const bs = await gerarBancoSaldo({
    borderos: bancoNovo.borderos.map(b => ({ ...b, saldoGeradoFixo: b.fixo ? b.gerado : null })),
    utilizacoes: bancoNovo.utilizacoes, socios: bancoNovo.socios,
  });
  const conf = await gerarConferencia({ fichas: r.fichas, borderosSemPagamento: r.semPagamento });
  const mm = nomePeriodo(c);
  return {
    fichas: { nome: `Fichas de Lancamento - ${mm}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from(fichas) },
    banco: { nome: `Banco de Saldo - ${mm}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(bs) },
    conferencia: { nome: `Conferencia - ${mm}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(conf) },
  };
}

// grava os 3 arquivos + extratos usados na pasta do período (mesma conexão Google do resto do sistema)
async function salvaNoDrive(c, arq) {
  const links = {};
  let pasta = null, driveErro = null;
  try {
    const t = await google.ensureTree();
    const conc = await google.ensureFolder(PASTA_DRIVE, t.subs['Impostos e conciliação'].id);
    const per = await google.ensureFolder(d10(c.de) + ' a ' + d10(c.ate), conc.id);
    pasta = 'https://drive.google.com/drive/folders/' + per.id;
    for (const [k, a] of Object.entries(arq)) links[k] = (await google.uploadNaPasta(per.id, a.buffer, a.nome, a.mime)).link;
    for (const x of (c.extratos || [])) await google.uploadNaPasta(per.id, Buffer.from(x.b64, 'base64'), `Extrato ${x.banco} ${nomePeriodo(c)}.pdf`, 'application/pdf');
  } catch (e) { driveErro = e.message; }
  return { links, pasta, driveErro };
}

router.post('/:id(\\d+)/fechar', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    if (c.status !== 'aberta') return res.status(409).json({ error: 'Esta conciliação não está aberta.' });
    const r = await roda(c);
    if (r.duvidas.length) return res.status(409).json({ error: `Ainda há ${r.duvidas.length} dúvida(s) para responder.` });
    const bancoNovo = banco.junta(r.base.banco, r);
    const arq = await arquivos(c, r, bancoNovo);
    const { links, pasta, driveErro } = await salvaNoDrive(c, arq);
    // refazer: substitui o fechamento anterior do mesmo período
    await query(`delete from conciliacao where status='fechada' and de >= $1::date and id<>$2`, [d10(c.de), c.id]);
    const resultado = { fichas: r.fichas, utilizacoes: r.utilizacoes, socios: r.socios, semPagamento: r.semPagamento, borderos: r.borderos, saldoInicial: r.saldoInicial, saldoFinal: r.saldoFinal };
    const c2 = (await query(`update conciliacao set status='fechada', resultado=$1, banco=$2, arquivos=$3, fechado_por=$4, fechado_em=now() where id=$5 returning *`,
      [JSON.stringify(resultado), JSON.stringify(bancoNovo), JSON.stringify({ links, pasta, driveErro, nomes: Object.fromEntries(Object.entries(arq).map(([k, a]) => [k, a.nome])) }), quem(req), c.id])).rows[0];
    res.json({ ok: true, ...resumo(c2, r), links, pasta, driveErro, disponivel: banco.disponivel(bancoNovo) });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

// reenvia ao Drive uma conciliação já fechada (ex.: a conexão com o Google tinha expirado)
router.post('/:id(\\d+)/drive', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    if (c.status !== 'fechada') return res.status(409).json({ error: 'Conciliação ainda não fechada.' });
    const arq = await arquivos(c, c.resultado, c.banco);
    const r = await salvaNoDrive(c, arq);
    const ant = c.arquivos || {};
    await query('update conciliacao set arquivos=$1 where id=$2', [JSON.stringify({ ...ant, links: r.links, pasta: r.pasta, driveErro: r.driveErro }), c.id]);
    if (r.driveErro) return res.status(502).json({ error: r.driveErro });
    res.json({ ok: true, ...r });
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.get('/:id(\\d+)/arquivo/:qual(fichas|banco|conferencia)', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    if (c.status !== 'fechada') return res.status(409).json({ error: 'Conciliação ainda não fechada.' });
    const r = c.resultado;
    const arq = await arquivos(c, r, c.banco);
    const a = arq[req.params.qual];
    res.set('Content-Type', a.mime);
    res.set('Content-Disposition', `attachment; filename="${a.nome}"`);
    res.send(a.buffer);
  } catch (e) { res.status(e.status || 500).json({ error: e.message }); }
});

router.delete('/regras/:chave', async (req, res) => {
  try { await query('delete from conc_regra where chave=$1', [req.params.chave]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
module.exports._htmlDuvidas = htmlDuvidas;
