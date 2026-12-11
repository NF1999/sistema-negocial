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
const motor = require('../conciliacao/motor');
const banco = require('../conciliacao/banco');
const { gerarFichasDocx } = require('../conciliacao/fichas');
const { gerarBancoSaldo, gerarConferencia } = require('../conciliacao/planilhas');
const { htmlsParaPdf } = require('../pdf_html');
const drive = require('../drive');
const router = express.Router();
router.use(exigeDiretoria);

const PASTA_DRIVE = 'Conciliação bancária';
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];
const quem = (req) => (req.user && req.user.nome) || null;
const d10 = (v) => (v instanceof Date ? v.toISOString().slice(0, 10) : v ? String(v).slice(0, 10) : null);
const brData = (iso) => iso ? iso.slice(8, 10) + '/' + iso.slice(5, 7) + '/' + iso.slice(0, 4) : '';
const moeda = (v) => (+v || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function mesExtenso(m) { return MESES[+m.slice(5, 7) - 1] + '/' + m.slice(0, 4); }
function addDias(iso, n) { const d = new Date(iso + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); }

// Banco de Saldo vigente ANTES do mês informado (último fechamento/importação anterior)
async function bancoAntes(mesRef) {
  return (await query(`select id, mes_ref, status, banco from conciliacao
     where status in ('fechada','importada') and mes_ref < $1 order by mes_ref desc, id desc limit 1`, [mesRef])).rows[0] || null;
}
async function regras() {
  return (await query('select chave, favorecido, tipo, descricao, clientes from conc_regra order by favorecido')).rows;
}
async function cedentes() {
  return (await query(`select distinct nome from pessoa where eh_cedente and nome is not null`)).rows.map(r => r.nome);
}
// borderôs da Negocial no período (a conta Bradesco é da Negocial; NF fica fora)
async function borderosPeriodo(de, ate) {
  const rows = (await query(
    `select b.numero, b.dt_movimentacao::text as data, p.nome as cliente,
            coalesce(b.valor_liquido,0) - coalesce(b.valor_recompra,0) - coalesce(b.valor_pendencias,0) as liquido,
            coalesce(b.valor_recompra,0) + coalesce(b.valor_pendencias,0) as ded
       from bordero b left join pessoa p on p.id = b.cedente_id
      where b.empresa_id = 1 and not coalesce(b.simulacao,false) and coalesce(b.situacao,'') <> 'C'
        and b.dt_movimentacao between $1::date and $2::date
      order by b.dt_movimentacao, b.numero`, [de, ate])).rows;
  return rows.map(r => ({ num: String(r.numero), data: d10(r.data), cliente: r.cliente || '', liquido: +r.liquido, ded: +r.ded }));
}

async function roda(c) {
  const base = await bancoAntes(c.mes_ref);
  if (!base) throw Object.assign(new Error('Importe antes o Banco de Saldo (planilha) do mês anterior.'), { status: 409 });
  const de = d10(c.de), ate = d10(c.ate);
  const lanc = (c.lancamentos || []).filter(l => { const p = (l.data || '').split('/'); const iso = p[2] + '-' + p[1] + '-' + p[0]; return iso >= de && iso <= ate; });
  const res = motor.processa({
    lancamentos: lanc, borderos: await borderosPeriodo(de, ate), poolInicial: banco.poolDe(base.banco),
    clientes: await cedentes(), regras: await regras(), respostas: c.respostas || {},
    mesRef: c.mes_ref, periodoInicio: de,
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
    const ult = (await query(`select id, mes_ref, status, banco, fechado_em, arquivos from conciliacao
       where status in ('fechada','importada') order by mes_ref desc, id desc limit 1`)).rows[0];
    const aberta = (await query(`select id, mes_ref, de, ate, status, extrato_nome from conciliacao where status='aberta' order by criado_em desc limit 1`)).rows[0];
    res.json({
      banco: ult ? { mes_ref: ult.mes_ref, status: ult.status, disponivel: banco.disponivel(ult.banco), borderos: ult.banco.borderos.length, arquivos: ult.arquivos } : null,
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
    const ja = (await query(`select 1 from conciliacao where status='fechada' and mes_ref >= $1 limit 1`, [mes])).rows[0];
    if (ja) return res.status(409).json({ error: 'Já existe conciliação fechada a partir de ' + mesExtenso(mes) + '. A planilha só serve como ponto de partida.' });
    await query(`delete from conciliacao where status='importada'`);
    await query(`insert into conciliacao (mes_ref, status, extrato_nome, banco, criado_por) values ($1,'importada',$2,$3,$4)`,
      [mes, req.body.nome || 'Banco de Saldo.xlsx', JSON.stringify(b), quem(req)]);
    res.json({ ok: true, mes_ref: mes, borderos: b.borderos.length, utilizacoes: b.utilizacoes.length, disponivel: banco.disponivel(b) });
  } catch (e) { res.status(400).json({ error: 'Não consegui ler a planilha: ' + e.message }); }
});

router.post('/analisar', async (req, res) => {
  try {
    const { de, ate } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(de || '') || !/^\d{4}-\d{2}-\d{2}$/.test(ate || '') || de > ate) return res.status(400).json({ error: 'Período inválido' });
    if (de.slice(0, 7) !== ate.slice(0, 7)) return res.status(400).json({ error: 'A conciliação é mensal: use datas do mesmo mês.' });
    const mes = de.slice(0, 7);
    const buf = Buffer.from(String(req.body.pdf || ''), 'base64');
    if (!buf.length) return res.status(400).json({ error: 'Anexe o extrato do Bradesco (PDF)' });
    const fech = (await query(`select id from conciliacao where status='fechada' and mes_ref=$1`, [mes])).rows[0];
    if (fech) {
      const depois = (await query(`select 1 from conciliacao where status='fechada' and mes_ref > $1 limit 1`, [mes])).rows[0];
      if (depois) return res.status(409).json({ error: mesExtenso(mes) + ' já está fechado e há meses fechados depois dele. Não dá para refazer.' });
      if (!req.body.refazer) return res.status(409).json({ error: mesExtenso(mes) + ' já está fechado. Para refazer, confirme.', podeRefazer: true });
    }
    let ext;
    try { ext = await parseExtrato(buf); } catch (e) { return res.status(400).json({ error: 'Não consegui ler o extrato: ' + e.message }); }
    if (!ext.lancamentos || !ext.lancamentos.length) return res.status(400).json({ error: 'Nenhum lançamento encontrado no PDF. É o extrato do Bradesco?' });
    // reaproveita as respostas de uma análise aberta do mesmo mês
    const ab = (await query(`select id, respostas from conciliacao where status='aberta' and mes_ref=$1 order by id desc limit 1`, [mes])).rows[0];
    let c;
    if (ab) {
      c = (await query(`update conciliacao set de=$1, ate=$2, extrato_nome=$3, lancamentos=$4, criado_por=$5, criado_em=now() where id=$6 returning *`,
        [de, ate, req.body.nome || 'extrato.pdf', JSON.stringify(ext.lancamentos), quem(req), ab.id])).rows[0];
    } else {
      c = (await query(`insert into conciliacao (mes_ref, de, ate, status, extrato_nome, lancamentos, criado_por) values ($1,$2,$3,'aberta',$4,$5,$6) returning *`,
        [mes, de, ate, req.body.nome || 'extrato.pdf', JSON.stringify(ext.lancamentos), quem(req)])).rows[0];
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
      corpo += '<div class="det">Pagamentos: ' + d.lancamentos.map(l => brData(l.data) + ' · R$ ' + moeda(l.valor)).join(' &nbsp;|&nbsp; ') + '</div>';
      if (d.sugestoes && d.sugestoes.length) corpo += '<div class="det">Borderôs do mesmo dia que podem ser deste pagamento: ' + d.sugestoes.map(b => b.num + ' (' + esc(b.cliente) + ')').join(', ') + '</div>';
      corpo += d.opcoes.map(o => '<div class="op">☐ ' + esc(o.rotulo) + (o.pedeCliente ? ': ______________________________' : o.pedeDescricao ? ': ______________________________' : '') + '</div>').join('');
      corpo += '<div class="op small">☐ Lembrar esta resposta nos próximos meses</div>';
    } else if (d.tipo === 'X') {
      corpo += '<table><tr><th>Borderô</th><th>Data</th><th>Cliente</th><th>Líquido + DED</th><th>Foi para o saldo</th><th>Pago por outra conta (R$)</th></tr>' +
        d.borderos.map(b => `<tr><td>${b.num}</td><td>${brData(b.data)}</td><td>${esc(b.cliente)}</td><td class="n">${moeda(b.liquido + b.ded)}</td><td class="c">☐</td><td></td></tr>`).join('') + '</table>';
    } else {
      corpo += '<div class="det">' + brData(d.data) + ' · R$ ' + moeda(d.valor) + ' · ' + esc(d.favorecido) + '</div>';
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
  <div>Negocial Factoring · Bradesco · ${esc(mesExtenso(c.mes_ref))} (${brData(d10(c.de))} a ${brData(d10(c.ate))}) · extrato ${esc(c.extrato_nome || '')}</div>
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
  const mm = c.mes_ref.slice(5, 7) + '-' + c.mes_ref.slice(0, 4);
  return {
    fichas: { nome: `Fichas de Lancamento - ${mm}.docx`, mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', buffer: Buffer.from(fichas) },
    banco: { nome: `Banco de Saldo - ${mm}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(bs) },
    conferencia: { nome: `Conferencia - ${mm}.xlsx`, mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buffer: Buffer.from(conf) },
  };
}

router.post('/:id(\\d+)/fechar', async (req, res) => {
  try {
    const c = await carrega(+req.params.id);
    if (c.status !== 'aberta') return res.status(409).json({ error: 'Esta conciliação não está aberta.' });
    const r = await roda(c);
    if (r.duvidas.length) return res.status(409).json({ error: `Ainda há ${r.duvidas.length} dúvida(s) para responder.` });
    const bancoNovo = banco.junta(r.base.banco, r);
    const arq = await arquivos(c, r, bancoNovo);
    const links = {};
    let driveErro = null;
    if (await drive.configurado()) {
      for (const [k, a] of Object.entries(arq)) {
        try { links[k] = (await drive.uploadArquivo(a.buffer, a.nome, a.mime, PASTA_DRIVE)).link; }
        catch (e) { driveErro = e.message; }
      }
    } else driveErro = 'Google Drive não conectado';
    // refazer: substitui o fechamento anterior do mesmo mês
    await query(`delete from conciliacao where status='fechada' and mes_ref=$1 and id<>$2`, [c.mes_ref, c.id]);
    const resultado = { fichas: r.fichas, utilizacoes: r.utilizacoes, socios: r.socios, semPagamento: r.semPagamento, borderos: r.borderos, saldoInicial: r.saldoInicial, saldoFinal: r.saldoFinal };
    const c2 = (await query(`update conciliacao set status='fechada', resultado=$1, banco=$2, arquivos=$3, fechado_por=$4, fechado_em=now() where id=$5 returning *`,
      [JSON.stringify(resultado), JSON.stringify(bancoNovo), JSON.stringify({ links, driveErro, nomes: Object.fromEntries(Object.entries(arq).map(([k, a]) => [k, a.nome])) }), quem(req), c.id])).rows[0];
    res.json({ ok: true, ...resumo(c2, r), links, driveErro, disponivel: banco.disponivel(bancoNovo) });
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
