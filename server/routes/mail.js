'use strict';
// Cliente de e-mail embutido: lê as caixas da Negocial por IMAP (Yahoo e Locaweb)
// e envia por SMTP. As credenciais vêm só de variáveis de ambiente (Render), nunca do banco.
const express = require('express');
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const { simpleParser } = require('mailparser');
const { exigeLogin } = require('../auth');
const { query } = require('../db');
const router = express.Router();

function dom(email) { return String(email || '').split('@')[1] || ''; }

// contas configuradas (só aparecem as que têm usuário+senha no ambiente)
function accounts() {
  const list = [];
  if (process.env.MAIL_YAHOO_USER && process.env.MAIL_YAHOO_PASS) {
    list.push({
      id: 'yahoo', nome: process.env.MAIL_YAHOO_USER,
      imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true },
      smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true },
      user: process.env.MAIL_YAHOO_USER, pass: process.env.MAIL_YAHOO_PASS
    });
  }
  if (process.env.MAIL_LOCAWEB_USER && process.env.MAIL_LOCAWEB_PASS) {
    // A Locaweb sempre serve as caixas em *.email-ssl.com.br (o certificado é desse domínio).
    // Só aceitamos um host configurado se for um servidor email-ssl.com.br; caso contrário usamos o padrão,
    // para evitar erro de certificado quando alguém põe o próprio domínio como host.
    const okSSL = h => h && /email-ssl\.com\.br$/i.test(String(h).trim());
    const imapHost = okSSL(process.env.MAIL_LOCAWEB_IMAP_HOST) ? process.env.MAIL_LOCAWEB_IMAP_HOST.trim() : 'imap.email-ssl.com.br';
    const smtpHost = okSSL(process.env.MAIL_LOCAWEB_SMTP_HOST) ? process.env.MAIL_LOCAWEB_SMTP_HOST.trim() : 'smtp.email-ssl.com.br';
    list.push({
      id: 'locaweb', nome: process.env.MAIL_LOCAWEB_USER,
      imap: { host: imapHost, port: Number(process.env.MAIL_LOCAWEB_IMAP_PORT) || 993, secure: true },
      smtp: { host: smtpHost, port: Number(process.env.MAIL_LOCAWEB_SMTP_PORT) || 465, secure: true },
      user: process.env.MAIL_LOCAWEB_USER, pass: process.env.MAIL_LOCAWEB_PASS
    });
  }
  return list;
}
function acctById(id) { return accounts().find(a => a.id === id); }

async function withImap(acct, fn) {
  const client = new ImapFlow({
    host: acct.imap.host, port: acct.imap.port, secure: acct.imap.secure,
    auth: { user: acct.user, pass: acct.pass }, logger: false,
    socketTimeout: 30000, greetingTimeout: 15000, connectionTimeout: 15000
  });
  await client.connect();
  try { return await fn(client); }
  finally { try { await client.logout(); } catch (e) { try { client.close(); } catch (e2) {} } }
}

// nome amigável das pastas especiais
function labelPasta(mb) {
  const su = (mb.specialUse || '').replace('\\', '');
  const map = { Inbox: 'Entrada', Sent: 'Enviados', Drafts: 'Rascunhos', Trash: 'Lixeira', Junk: 'Spam', Archive: 'Arquivo', All: 'Todos' };
  if (/^inbox$/i.test(mb.path)) return 'Entrada';
  return map[su] || mb.name || mb.path;
}

// GET /accounts -> contas configuradas (sem expor senha)
router.get('/accounts', exigeLogin, (req, res) => {
  res.json({ contas: accounts().map(a => ({ id: a.id, nome: a.nome })) });
});

// GET /folders?acct= -> lista as pastas da conta
router.get('/folders', exigeLogin, async (req, res) => {
  const acct = acctById(req.query.acct);
  if (!acct) return res.status(404).json({ error: 'Conta não configurada' });
  try {
    const list = await withImap(acct, async client => {
      const out = [];
      for (const mb of await client.list()) {
        if (mb.flags && (mb.flags.has('\\Noselect') || mb.flags.has('\\NonExistent'))) continue;
        out.push({ path: mb.path, nome: labelPasta(mb), special: (mb.specialUse || '').replace('\\', '') || null });
      }
      return out;
    });
    // Entrada primeiro, depois Enviados/Rascunhos/resto
    const ordem = { Entrada: 0, Enviados: 1, Rascunhos: 2, Arquivo: 3, Spam: 8, Lixeira: 9 };
    list.sort((a, b) => (ordem[a.nome] != null ? ordem[a.nome] : 5) - (ordem[b.nome] != null ? ordem[b.nome] : 5) || a.nome.localeCompare(b.nome));
    res.json({ pastas: list });
  } catch (err) { res.status(502).json({ error: traduzErro(err) }); }
});

// GET /messages?acct=&folder=INBOX&page=1&limit=30 -> cabeçalhos (mais recentes primeiro)
router.get('/messages', exigeLogin, async (req, res) => {
  const acct = acctById(req.query.acct);
  if (!acct) return res.status(404).json({ error: 'Conta não configurada' });
  const folder = req.query.folder || 'INBOX';
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(60, Math.max(5, Number(req.query.limit) || 30));
  try {
    const data = await withImap(acct, async client => {
      const lock = await client.getMailboxLock(folder);
      try {
        const total = client.mailbox.exists || 0;
        if (!total) return { total: 0, mensagens: [] };
        const fim = total - (page - 1) * limit;
        const ini = Math.max(1, fim - limit + 1);
        if (fim < 1) return { total, mensagens: [] };
        const msgs = [];
        for await (const m of client.fetch(`${ini}:${fim}`, { uid: true, flags: true, envelope: true, size: true })) {
          const env = m.envelope || {};
          const de = (env.from && env.from[0]) || {};
          msgs.push({
            uid: m.uid, lido: m.flags ? m.flags.has('\\Seen') : true,
            de_nome: de.name || de.address || '', de_email: de.address || '',
            assunto: env.subject || '(sem assunto)', data: env.date ? new Date(env.date).toISOString() : null,
            tamanho: m.size || 0
          });
        }
        msgs.reverse();
        return { total, mensagens: msgs };
      } finally { lock.release(); }
    });
    res.json(data);
  } catch (err) { res.status(502).json({ error: traduzErro(err) }); }
});

// GET /message?acct=&folder=&uid= -> corpo completo (marca como lida)
router.get('/message', exigeLogin, async (req, res) => {
  const acct = acctById(req.query.acct);
  if (!acct) return res.status(404).json({ error: 'Conta não configurada' });
  const folder = req.query.folder || 'INBOX';
  const uid = Number(req.query.uid);
  if (!uid) return res.status(400).json({ error: 'uid inválido' });
  try {
    const data = await withImap(acct, async client => {
      const lock = await client.getMailboxLock(folder);
      try {
        const dl = await client.download(String(uid), undefined, { uid: true });
        if (!dl || !dl.content) return null;
        const parsed = await simpleParser(dl.content);
        try { await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true }); } catch (e) {}
        return {
          uid, assunto: parsed.subject || '(sem assunto)',
          de: parsed.from ? parsed.from.text : '', para: parsed.to ? parsed.to.text : '',
          data: parsed.date ? parsed.date.toISOString() : null,
          html: parsed.html || null, texto: parsed.text || '',
          anexos: (parsed.attachments || []).map(a => ({ nome: a.filename || 'anexo', tamanho: a.size || 0, tipo: a.contentType || '' }))
        };
      } finally { lock.release(); }
    });
    if (!data) return res.status(404).json({ error: 'Mensagem não encontrada' });
    res.json(data);
  } catch (err) { res.status(502).json({ error: traduzErro(err) }); }
});

// POST /send {acct,to,cc,subject,text,html} -> envia por SMTP
router.post('/send', exigeLogin, async (req, res) => {
  const acct = acctById(req.body.acct);
  if (!acct) return res.status(404).json({ error: 'Conta não configurada' });
  const to = String(req.body.to || '').trim();
  if (!to) return res.status(400).json({ error: 'Informe o destinatário' });
  try {
    const tx = nodemailer.createTransport({
      host: acct.smtp.host, port: acct.smtp.port, secure: acct.smtp.secure,
      auth: { user: acct.user, pass: acct.pass }
    });
    const info = await tx.sendMail({
      from: acct.nome, to, cc: req.body.cc || undefined,
      subject: String(req.body.subject || '(sem assunto)'),
      text: req.body.text || undefined, html: req.body.html || undefined
    });
    res.json({ ok: true, id: info.messageId });
  } catch (err) { res.status(502).json({ error: traduzErro(err) }); }
});

// POST /teste {acct,to} -> e-mail de teste mínimo (só texto, sem anexo), pelo mesmo caminho dos envios do sistema.
// Serve para separar problema da conta/servidor de problema do conteúdo (anexo, HTML).
router.post('/teste', exigeLogin, async (req, res) => {
  const to = String(req.body.to || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) return res.status(400).json({ error: 'Informe um e-mail válido' });
  try {
    const r = await enviar(req.body.acct, { to, subject: 'Teste do sistema Negocial',
      text: 'Teste de envio do sistema Negocial (sem anexo). Pode apagar.', assinatura: await assinaturaDe(req.user) });
    res.json({ ok: true, conta: r.conta, aceitos: r.aceitos, resposta: r.resposta });
  } catch (err) { res.status(502).json({ error: String(err.message || err) }); }
});

// assinatura do usuário logado (ou null)
async function assinaturaDe(user) {
  if (!user || !user.id) return null;
  try { const r = (await query('select assinatura_html from usuario where id=$1', [user.id])).rows[0]; return (r && r.assinatura_html) || null; }
  catch (e) { return null; }
}

function traduzErro(err) {
  const m = String((err && err.message) || err || '');
  if (/auth|credential|login|invalid.*password|AUTHENTICATIONFAILED/i.test(m)) return 'Falha de autenticação — confira usuário e senha de app no Render.';
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) return 'Servidor de e-mail não encontrado — confira o host (IMAP/SMTP).';
  if (/ETIMEDOUT|timeout|ECONNREFUSED/i.test(m)) return 'Sem conexão com o servidor de e-mail (host/porta).';
  return m || 'Erro ao falar com o servidor de e-mail';
}

// Envia por SMTP e guarda uma cópia na pasta Enviados da própria conta (IMAP), para aparecer
// no Thunderbird como se tivesse saído de lá. msg: { to, cc, bcc, subject, text, html, attachments }
// Assinatura (HTML do Thunderbird): tira <head>/<link>/<script>, e as imagens embutidas (data:) viram
// anexos inline (cid), porque Gmail/Yahoo/Outlook bloqueiam imagem data: no corpo do e-mail.
function preparaAssinatura(sigHtml) {
  let h = String(sigHtml || '');
  const m = h.match(/<body[^>]*>([\s\S]*)<\/body>/i);
  if (m) h = m[1];
  h = h.replace(/<head[\s\S]*?<\/head>/gi, '').replace(/<link[^>]*>/gi, '').replace(/<script[\s\S]*?<\/script>/gi, '')
       .replace(/<\/?(html|body)[^>]*>/gi, '').trim();
  const anexos = [];
  h = h.replace(/src=(["'])data:(image\/[a-z0-9.+-]+);base64,([^"']+)\1/gi, (x, q, mime, b64) => {
    const n = anexos.length + 1, cid = 'assinatura' + n + '@negocial';
    const ext = (mime.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
    anexos.push({ filename: 'assinatura' + n + '.' + ext, content: Buffer.from(b64.replace(/\s+/g, ''), 'base64'), contentType: mime, cid, contentDisposition: 'inline' });
    return 'src=' + q + 'cid:' + cid + q;
  });
  return { html: h, anexos };
}

async function enviar(acctId, msg) {
  if (msg && msg.assinatura) {
    const sig = preparaAssinatura(msg.assinatura);
    msg = Object.assign({}, msg);
    delete msg.assinatura;
    if (sig.html) {
      const corpo = msg.html || ('<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#141414">' +
        String(msg.text || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</div>');
      msg.html = corpo + '<br>' + sig.html;
      msg.attachments = (msg.attachments || []).concat(sig.anexos);
    }
  }

  const acct = acctById(acctId) || accounts()[0];
  if (!acct) throw new Error('Nenhuma conta de e-mail configurada no servidor (MAIL_LOCAWEB_* ou MAIL_YAHOO_* no Render).');
  const MailComposer = require('nodemailer/lib/mail-composer');
  const dominio = dom(acct.user) || 'negocialfactoring.com.br';
  const mail = Object.assign({}, msg, {
    from: acct.nome,
    messageId: '<' + Date.now().toString(36) + '.' + Math.random().toString(36).slice(2) + '@' + dominio + '>',
    date: new Date()
  });
  // O Render (plano Free do web service) bloqueia a saída nas portas SMTP 25, 465 e 587.
  // A Locaweb aceita também a porta 2525 (STARTTLS): se a porta configurada não conecta, tenta a 2525.
  const tentativas = [{ port: acct.smtp.port, secure: acct.smtp.secure }];
  if (acct.id === 'locaweb' && acct.smtp.port !== 2525) tentativas.push({ port: 2525, secure: false });
  let info, ultimoErro;
  for (const t of tentativas) {
    const tx = nodemailer.createTransport({
      host: acct.smtp.host, port: t.port, secure: t.secure, requireTLS: !t.secure,
      auth: { user: acct.user, pass: acct.pass },
      connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 90000
    });
    // a Locaweb às vezes devolve erro temporário (4xx, ex.: "451 4.3.0 queue file write error"): tenta de novo
    let tentou = 0;
    const manda = async () => {
      for (;;) {
        try { return await tx.sendMail(mail); }
        catch (e) {
          const cod = Number(e.responseCode) || 0;
          if (cod >= 400 && cod < 500 && tentou < 3) {
            tentou++; console.error('[mail] erro temporário', cod, e.message, '- nova tentativa', tentou);
            await new Promise(r => setTimeout(r, 4000 * tentou)); continue;
          }
          throw e;
        }
      }
    };
    try { info = await manda(); console.log('[mail] SMTP ok na porta', t.port, tentou ? '(após ' + tentou + ' nova(s) tentativa(s))' : ''); break; }
    catch (err) {
      ultimoErro = err;
      const semConexao = /ETIMEDOUT|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|timeout|Greeting never received/i.test(String(err.code || '') + ' ' + String(err.message || ''));
      console.error('[mail] SMTP porta', t.port, 'falhou:', err.code || '', err.message);
      if (!semConexao) break; // erro de senha, destinatário etc.: não adianta outra porta
    }
  }
  if (!info) throw new Error(traduzErro(ultimoErro));
  // cópia em Enviados (falhar aqui não desfaz o envio)
  let copiaEnviados = false, pastaEnviados = '', erroEnviados = '';
  try {
    const raw = await new Promise((ok, ko) => {
      const c = new MailComposer(Object.assign({}, mail)).compile(); c.keepBcc = true;
      c.build((e, m) => e ? ko(e) : ok(m));
    });
    await withImap(acct, async (client) => {
      const boxes = await client.list();
      const nomeDe = b => String(b.name || String(b.path || '').split(b.delimiter || '/').pop() || '');
      // Locaweb: o Webmail mostra como "Enviados" a pasta INBOX/Sent (há também uma "Sent" vazia fora da INBOX)
      let sent = boxes.find(b => /^INBOX[./]Sent$/i.test(b.path)) ||
        boxes.find(b => b.specialUse === '\\Sent') ||
        boxes.find(b => /^(sent|enviad|itens enviados|sent items|sent messages|mensagens enviadas)/i.test(nomeDe(b)));
      if (!sent) {
        // sem pasta de enviados: cria "Sent" (o Thunderbird e o webmail mostram como Enviados)
        const pref = boxes.some(b => /^INBOX[.\/]/i.test(b.path)) ? 'INBOX.' : '';
        await client.mailboxCreate(pref + 'Sent').catch(() => {});
        sent = { path: pref + 'Sent' };
      }
      await client.append(sent.path, raw, ['\\Seen']);
      copiaEnviados = true; pastaEnviados = sent.path;
    });
  } catch (e) { erroEnviados = String(e.message || e).slice(0, 200); console.error('[mail] cópia em Enviados falhou:', e.message); }
  console.log('[mail] enviado', { de: acct.nome, para: msg.to, id: info.messageId, aceito: info.accepted, recusado: info.rejected, enviados: pastaEnviados || erroEnviados });
  return { ok: true, id: info.messageId, conta: acct.nome, copiaEnviados, pastaEnviados, erroEnviados,
    aceitos: info.accepted || [], recusados: info.rejected || [], resposta: String(info.response || '').slice(0, 200) };
}

module.exports = router;
module.exports.accounts = accounts;
module.exports.enviar = enviar;
module.exports.assinaturaDe = assinaturaDe;
module.exports.preparaAssinatura = preparaAssinatura;
