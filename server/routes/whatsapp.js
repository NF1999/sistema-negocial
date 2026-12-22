'use strict';
// WhatsApp oficial: envios automáticos (aviso de cessão e borderô), conversas e webhook da Meta.
// Fora do webhook, tudo passa pelo portão geral da API (só Diretoria).
const express = require('express');
const crypto = require('crypto');
const { PDFDocument } = require('pdf-lib');
const { exigeLogin } = require('../auth');
const { query } = require('../db');
const { htmlsParaPdf } = require('../pdf_html');
const wa = require('../whatsapp');
const { bytesDoArquivo, nomeArquivo } = require('./operacoes');
const router = express.Router();

const falha = (res, e, cod) => res.status(cod || 500).json({ error: String((e && e.message) || e).split('\n')[0], incerto: !!(e && e.incerto) });
function exigeLigado(req, res, next) {
  if (wa.ligado()) return next();
  res.status(409).json({ error: 'O WhatsApp oficial ainda não está conectado' });
}

// ===== WEBHOOK (chamado pela Meta, sem login; vale a assinatura) =====
router.get('/webhook', (req, res) => {
  const a = Buffer.from(String(req.query['hub.verify_token'] || '')), b = Buffer.from(wa.env('WHATSAPP_VERIFY_TOKEN'));
  if (req.query['hub.mode'] === 'subscribe' && b.length && a.length === b.length && crypto.timingSafeEqual(a, b)) {
    return res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  }
  res.sendStatus(403);
});
// o corpo chega cru (ver server/index.js): a assinatura é calculada sobre os bytes originais
router.post('/webhook', async (req, res) => {
  if (!wa.assinaturaOk(req.body, req.get('x-hub-signature-256'))) return res.sendStatus(401);
  let corpo;
  try { corpo = JSON.parse(req.body.toString('utf8')); } catch (e) { return res.sendStatus(400); }
  try { await wa.recebe(corpo); res.sendStatus(200); }
  catch (e) { console.error('[whatsapp] webhook:', e.message); res.sendStatus(500); } // a Meta manda de novo por até 7 dias
});

// ===== LIGAÇÃO =====
router.get('/estado', exigeLogin, async (req, res) => {
  try {
    const n = (await query('select coalesce(sum(nao_lidas),0)::int as n from whatsapp_contato')).rows[0].n;
    res.json({ ligado: wa.ligado(), faltam: wa.faltam(), nao_lidas: n });
  } catch (e) { falha(res, e); }
});
// confere na Meta o número e a aprovação dos modelos
router.get('/verificar', exigeLogin, exigeLigado, async (req, res) => {
  try {
    const numero = await wa.chama('/' + wa.env('WHATSAPP_PHONE_ID') + '?fields=display_phone_number,verified_name,quality_rating,status,name_status');
    res.json({ numero, modelos: await wa.modelosNaMeta() });
  } catch (e) { falha(res, e, 502); }
});
router.post('/modelos', exigeLogin, exigeLigado, async (req, res) => {
  try {
    const novos = (await wa.modelosNaMeta()).filter((m) => !m.situacao);
    if (novos.length) {
      const [pdf] = await htmlsParaPdf([{ nome: 'exemplo.pdf', html: '<h2>Negocial Factoring</h2><p>Documento de exemplo para aprovação do modelo de mensagem.</p>' }]);
      for (const m of novos) await wa.criaModelo(m.nome, pdf.buffer);
    }
    res.json({ ok: true, enviados: novos.map((m) => m.nome), modelos: await wa.modelosNaMeta() });
  } catch (e) { falha(res, e, 502); }
});

// ===== ENVIOS AUTOMÁTICOS =====
// junta carta, boletos e notas num PDF só: uma mensagem (e uma tarifa) por cliente
async function juntaPdf(partes) {
  const out = await PDFDocument.create();
  for (const p of partes) {
    try {
      if (p.buffer.subarray(0, 1024).includes('%PDF-')) {
        const d = await PDFDocument.load(p.buffer);
        (await out.copyPages(d, d.getPageIndices())).forEach((g) => out.addPage(g));
      } else {
        const img = p.buffer[0] === 0xff && p.buffer[1] === 0xd8 ? await out.embedJpg(p.buffer) : await out.embedPng(p.buffer);
        const t = img.scaleToFit(555, 802), pg = out.addPage([595, 842]);
        pg.drawImage(img, { x: (595 - t.width) / 2, y: (842 - t.height) / 2, width: t.width, height: t.height });
      }
    } catch (e) { throw new Error('O arquivo "' + p.nome + '" não pôde entrar no PDF. Desmarque-o e envie de novo.'); }
  }
  return Buffer.from(await out.save());
}
// contato pronto para receber modelo: telefone válido, autorização registrada e sem pedido de saída
async function preparaContato(req, pessoaId) {
  const fone = wa.normalizaFone(req.body.fone);
  if (!fone) throw Object.assign(new Error('Celular inválido. Informe um número só, com DDD.'), { cod: 400 });
  const c = await wa.contatoDe({ fone, pessoaId });
  if (c.saiu_em) throw Object.assign(new Error('Este cliente pediu para não receber mensagens pelo WhatsApp'), { cod: 409 });
  if (!c.autorizado_em) {
    if (req.body.autorizado !== true) throw Object.assign(new Error('Confirme que o cliente autorizou receber mensagens pelo WhatsApp'), { cod: 400 });
    await query('update whatsapp_contato set autorizado_em=now(), autorizado_por=$2 where id=$1', [c.id, (req.user && req.user.nome) || null]);
  }
  return c;
}
async function borderoOficial(id) {
  const b = (await query(
    `select b.id, b.numero, b.simulacao, b.cedente_id, b.dt_movimentacao::text as data, e.oficial, p.nome as cedente
       from bordero b join empresa e on e.id=b.empresa_id left join pessoa p on p.id=b.cedente_id where b.id=$1`, [id])).rows[0];
  if (!b) throw Object.assign(new Error('Borderô não encontrado'), { cod: 404 });
  if (!b.oficial) throw Object.assign(new Error('O número oficial é só da Negocial. Para a NF, use os outros botões.'), { cod: 400 });
  if (b.simulacao) throw Object.assign(new Error('Simulação não vai pelo número oficial'), { cod: 400 });
  return b;
}
const dataBR = (s) => String(s || '').slice(0, 10).split('-').reverse().join('/');

// GET /contato?fone= -> autorização e texto que o cliente vai receber (para a conferência antes do envio)
router.get('/contato', exigeLogin, async (req, res) => {
  try {
    const fone = wa.normalizaFone(req.query.fone);
    const c = fone && (await query('select autorizado_em, saiu_em from whatsapp_contato where chave=$1', [wa.chaveFone(fone)])).rows[0];
    res.json({ valido: !!fone, autorizado: !!(c && c.autorizado_em), saiu: !!(c && c.saiu_em) });
  } catch (e) { falha(res, e); }
});

// POST /borderos/:id/aviso { sacado_id, titulo_ids, fone, autorizado, carta_html, boletos_html, arquivo_ids }
router.post('/borderos/:id/aviso', exigeLogin, exigeLigado, async (req, res) => {
  try {
    const b = await borderoOficial(Number(req.params.id));
    const ids = (Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids : []).map(Number).filter(Boolean);
    const tits = (await query(
      `select t.id, t.numero_doc, s.id as sacado_id, s.nome as sacado, (t.dt_vencimento < current_date) as vencido
         from titulo t join pessoa s on s.id=t.sacado_id
        where t.bordero_id=$1 and t.sacado_id=$2 and t.id = any($3::bigint[]) and t.situacao<>'C' order by t.dt_vencimento, t.id`,
      [b.id, Number(req.body.sacado_id) || 0, ids])).rows;
    if (!tits.length || tits.length !== new Set(ids).size) return res.status(400).json({ error: 'Confira os títulos marcados' });
    if (tits.some((t) => t.vencido)) return res.status(400).json({ error: 'Há título vencido marcado. A Meta proíbe cobrança pelo WhatsApp oficial: use o e-mail.' });
    if (!req.body.carta_html) return res.status(400).json({ error: 'Faltou a carta' });
    const htmls = [{ nome: 'Carta', html: String(req.body.carta_html) }];
    if (req.body.boletos_html) htmls.push({ nome: 'Boletos', html: String(req.body.boletos_html) });
    const contato = await preparaContato(req, tits[0].sacado_id);
    const partes = await htmlsParaPdf(htmls);
    const arqIds = (Array.isArray(req.body.arquivo_ids) ? req.body.arquivo_ids : []).map(Number).filter(Boolean);
    const arqs = (await query('select id, nome, mime, conteudo, drive_id from bordero_arquivo where bordero_id=$1 and id = any($2::bigint[]) order by id', [b.id, arqIds])).rows;
    for (const a of arqs) partes.push({ nome: a.nome, buffer: await bytesDoArquivo(a) });
    const nums = tits.map((t) => String(t.numero_doc || '').trim()).filter(Boolean);
    const params = { sacado: tits[0].sacado, cedente: b.cedente, titulos: 'nº ' + nums.slice(0, 6).join(', ') + (nums.length > 6 ? ' e mais ' + (nums.length - 6) : '') };
    const arquivo = { nome: nomeArquivo('Aviso de cessão - ' + tits[0].sacado) + '.pdf', mime: 'application/pdf', buffer: await juntaPdf(partes) };
    const texto = wa.textoDoModelo('aviso_cessao_titulos', params);
    const registra = (msgId) => query(
      `insert into aviso_cessao (bordero_id, sacado_id, titulo_ids, canal, texto, criado_por, anexos, whatsapp_msg_id) values ($1,$2,$3,'whatsapp',$4,$5,$6,$7)`,
      [b.id, tits[0].sacado_id, ids, texto, (req.user && req.user.nome) || null, partes.map((p) => p.nome), msgId]);
    let id;
    try { id = await wa.envia(contato, { tipo: 'document', texto, modelo: 'aviso_cessao_titulos', params, arquivo, borderoId: b.id, user: req.user }); }
    catch (e) { if (e.mensagemId) await registra(e.mensagemId); throw e; }
    await registra(id);
    res.json({ ok: true, mensagem_id: id, anexos: partes.map((p) => p.nome) });
  } catch (e) { falha(res, e, e.cod || 502); }
});

// POST /borderos/:id/cedente { fone, autorizado, pdf_html }
router.post('/borderos/:id/cedente', exigeLogin, exigeLigado, async (req, res) => {
  try {
    const b = await borderoOficial(Number(req.params.id));
    if (!req.body.pdf_html) return res.status(400).json({ error: 'Faltou o borderô' });
    const contato = await preparaContato(req, b.cedente_id);
    const [pdf] = await htmlsParaPdf([{ nome: 'Borderô ' + b.numero + '.pdf', html: String(req.body.pdf_html) }]);
    const params = { cedente: b.cedente, numero: b.numero, data: dataBR(b.data) };
    const texto = wa.textoDoModelo('envio_bordero', params);
    const registra = (msgId, erro) => query(
      `insert into bordero_envio_cedente (bordero_id, criado_por, email_para, texto, anexos, ok, erro, whatsapp_msg_id) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [b.id, (req.user && req.user.nome) || null, 'WhatsApp ' + contato.fone, texto, [pdf.nome], !erro, erro || null, msgId]);
    let id;
    try { id = await wa.envia(contato, { tipo: 'document', texto, modelo: 'envio_bordero', params, arquivo: { nome: pdf.nome, mime: 'application/pdf', buffer: pdf.buffer }, borderoId: b.id, user: req.user }); }
    catch (e) { if (e.mensagemId) await registra(e.mensagemId, e.message); throw e; }
    await registra(id);
    res.json({ ok: true, mensagem_id: id, para: 'WhatsApp ' + contato.fone, quando: new Date().toISOString() });
  } catch (e) { falha(res, e, e.cod || 502); }
});

// ===== CONVERSAS =====
router.get('/conversas', exigeLogin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const rows = (await query(
      `select c.id, coalesce(p.nome, c.nome_perfil, c.fone, 'Sem número') as nome, c.fone, c.nome_perfil, c.nao_lidas, c.ultima_msg_em, (c.saiu_em is not null) as saiu,
              m.texto, m.entrada, m.situacao, m.arquivo_nome, m.tipo
         from whatsapp_contato c left join pessoa p on p.id=c.pessoa_id
         join lateral (select texto, entrada, situacao, arquivo_nome, tipo from whatsapp_mensagem where contato_id=c.id order by criado_em desc, id desc limit 1) m on true
        where $1='' or p.nome ilike '%'||$1||'%' or c.nome_perfil ilike '%'||$1||'%' or ($2<>'' and c.fone like '%'||$2||'%')
        order by c.ultima_msg_em desc nulls last limit 200`, [q.replace(/[%_\\]/g, '\\$&'), q.replace(/\D/g, '')])).rows;
    res.json({ conversas: rows });
  } catch (e) { falha(res, e); }
});
router.get('/conversas/:id/mensagens', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id) || 0;
    const c = (await query(
      `select c.id, coalesce(p.nome, c.nome_perfil, c.fone, 'Sem número') as nome, c.nome_perfil, c.fone, c.nao_lidas, (c.saiu_em is not null) as saiu,
              c.ultima_entrada + interval '24 hours' as livre_ate, coalesce(c.ultima_entrada > now() - interval '24 hours', false) as livre
         from whatsapp_contato c left join pessoa p on p.id=c.pessoa_id where c.id=$1`, [id])).rows[0];
    if (!c) return res.status(404).json({ error: 'Conversa não encontrada' });
    const ms = (await query(
      `select m.id, m.entrada, m.tipo, m.texto, m.arquivo_nome, m.arquivo_mime, m.situacao, m.erro, m.criado_por, m.criado_em, m.entregue_em, m.lido_em,
              (m.midia_id is not null or exists (select 1 from whatsapp_arquivo a where a.mensagem_id=m.id)) as tem_arquivo
         from whatsapp_mensagem m where m.contato_id=$1 order by m.criado_em desc, m.id desc limit 200`, [id])).rows.reverse();
    res.json({ contato: c, mensagens: ms });
  } catch (e) { falha(res, e); }
});
router.post('/conversas/:id/lida', exigeLogin, async (req, res) => {
  try { await query('update whatsapp_contato set nao_lidas=0 where id=$1', [Number(req.params.id) || 0]); res.json({ ok: true }); }
  catch (e) { falha(res, e); }
});
// reativa quem pediu para sair (só quando o próprio cliente pedir de volta) ou marca a saída pedida por outro meio
router.post('/conversas/:id/saida', exigeLogin, async (req, res) => {
  try {
    await query('update whatsapp_contato set saiu_em = case when $2 then coalesce(saiu_em, now()) end where id=$1', [Number(req.params.id) || 0, req.body.saiu === true]);
    res.json({ ok: true });
  } catch (e) { falha(res, e); }
});
async function contatoLivre(id) {
  const c = (await query(`select *, coalesce(ultima_entrada > now() - interval '24 hours', false) as livre from whatsapp_contato where id=$1`, [Number(id) || 0])).rows[0];
  if (!c) throw Object.assign(new Error('Conversa não encontrada'), { cod: 404 });
  if (!c.livre) throw Object.assign(new Error('Passaram 24 horas desde a última mensagem do cliente. A Meta só libera a resposta depois que ele escrever de novo.'), { cod: 409 });
  return c;
}
router.post('/conversas/:id/texto', exigeLogin, exigeLigado, async (req, res) => {
  try {
    const texto = String(req.body.texto || '').trim();
    if (!texto) return res.status(400).json({ error: 'Escreva a mensagem' });
    if (texto.length > 4096) return res.status(400).json({ error: 'Mensagem longa demais (máximo 4.096 letras)' });
    res.json({ ok: true, mensagem_id: await wa.envia(await contatoLivre(req.params.id), { tipo: 'text', texto, user: req.user }) });
  } catch (e) { falha(res, e, e.cod || 502); }
});
router.post('/conversas/:id/arquivo', exigeLogin, exigeLigado, express.raw({ type: () => true, limit: '16mb' }), async (req, res) => {
  try {
    if (!Buffer.isBuffer(req.body) || !req.body.length) return res.status(400).json({ error: 'Arquivo vazio' });
    const mime = String(req.get('content-type') || '').split(';')[0];
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(mime)) return res.status(400).json({ error: 'Envie PDF, JPG ou PNG' });
    const img = mime.startsWith('image/');
    if (img && req.body.length > 5 * 1024 * 1024) return res.status(400).json({ error: 'Imagem acima de 5 MB' });
    const arquivo = { nome: nomeArquivo(String(req.query.nome || 'arquivo')), mime, buffer: req.body };
    res.json({ ok: true, mensagem_id: await wa.envia(await contatoLivre(req.params.id), { tipo: img ? 'image' : 'document', arquivo, user: req.user }) });
  } catch (e) { falha(res, e, e.cod || 502); }
});
router.get('/mensagens/:id', exigeLogin, async (req, res) => {
  try {
    const m = (await query('select id, contato_id, situacao, erro from whatsapp_mensagem where id=$1', [Number(req.params.id) || 0])).rows[0];
    if (!m) return res.status(404).json({ error: 'Mensagem não encontrada' });
    res.json(m);
  } catch (e) { falha(res, e); }
});
router.get('/mensagens/:id/arquivo', exigeLogin, async (req, res) => {
  try {
    const m = (await query(
      `select m.id, m.entrada, m.tipo, m.midia_id, m.arquivo_nome, m.arquivo_mime, a.conteudo from whatsapp_mensagem m
         left join whatsapp_arquivo a on a.mensagem_id=m.id where m.id=$1`, [Number(req.params.id) || 0])).rows[0];
    if (!m) return res.status(404).json({ error: 'Arquivo não encontrado' });
    let buf = m.conteudo;
    if (!buf && m.entrada && m.midia_id && wa.ligado()) {
      try { buf = await wa.guardaMidia(m.id, m.midia_id); } catch (e) { return falha(res, 'Não consegui baixar o arquivo da Meta: ' + e.message, 502); }
    }
    if (!buf) return res.status(410).json({ error: 'Este arquivo já saiu do sistema (os enviados ficam 60 dias)' });
    // só tipos que o navegador mostra sem risco; o resto baixa como arquivo comum
    const mime = String(m.arquivo_mime || '').split(';')[0];
    const seguro = /^(application\/pdf|image\/(jpeg|png|webp)|audio\/(ogg|mpeg|mp4|aac|amr)|video\/mp4)$/.test(mime);
    res.setHeader('Content-Type', seguro ? mime : 'application/octet-stream');
    res.setHeader('Content-Disposition', (seguro ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(m.arquivo_nome || m.tipo));
    res.send(buf);
  } catch (e) { falha(res, e); }
});

module.exports = router;
