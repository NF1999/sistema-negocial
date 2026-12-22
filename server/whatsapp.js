'use strict';
// WhatsApp oficial da Negocial, direto na Cloud API da Meta (sem empresa parceira).
// Credenciais só em variáveis de ambiente do Render, nunca no código nem no banco:
//   WHATSAPP_TOKEN         token permanente do usuário do sistema (Meta Business)
//   WHATSAPP_PHONE_ID      ID do número de telefone (não é o telefone)
//   WHATSAPP_WABA_ID       ID da conta do WhatsApp Business
//   WHATSAPP_APP_ID        ID do aplicativo na Meta (para cadastrar os modelos)
//   WHATSAPP_APP_SECRET    chave secreta do aplicativo (confere a assinatura do que a Meta envia)
//   WHATSAPP_VERIFY_TOKEN  senha inventada por nós, repetida na tela de webhook da Meta
// Enquanto faltar alguma, o sistema continua exatamente como antes.
const crypto = require('crypto');
const { pool, query } = require('./db');

const BASE = () => (process.env.WHATSAPP_API_BASE || 'https://graph.facebook.com/v26.0').replace(/\/+$/, '');
const env = (k) => String(process.env[k] || '').trim();
const VARS = ['WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'WHATSAPP_WABA_ID', 'WHATSAPP_APP_ID', 'WHATSAPP_APP_SECRET', 'WHATSAPP_VERIFY_TOKEN'];
const faltam = () => VARS.filter((k) => !env(k));
const ligado = () => !faltam().length;

// ---- modelos de mensagem (a Meta aprova cada texto antes do uso) ----
// O texto diz com clareza o que é o envio. Cobrança de vencidos NÃO entra aqui: a política da Meta proíbe.
const RODAPE = 'Para não receber mais mensagens, responda SAIR.';
const MODELOS = {
  aviso_cessao_titulos: {
    texto: 'Prezados, {{sacado}}.\n\nInformamos que a Negocial Factoring adquiriu os seguintes títulos emitidos por {{cedente}} contra a sua empresa: {{titulos}}.\n\nO aviso de cessão e os documentos dos títulos seguem no PDF em anexo. Se houver qualquer divergência, responda a esta mensagem.',
    exemplo: { sacado: 'COMERCIAL EXEMPLO LTDA', cedente: 'INDUSTRIA MODELO LTDA', titulos: 'nº 1234-A, 1234-B' },
  },
  envio_bordero: {
    texto: 'Prezados, {{cedente}}.\n\nSegue em anexo o PDF do borderô nº {{numero}}, da operação realizada em {{data}} com a Negocial Factoring.\n\nQualquer dúvida, responda a esta mensagem.',
    exemplo: { cedente: 'INDUSTRIA MODELO LTDA', numero: '1234', data: '01/12/2026' },
  },
};
// a Meta recusa variável com quebra de linha, tabulação ou vários espaços seguidos
const limpa = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 300) || '-';
function textoDoModelo(nome, params) {
  return MODELOS[nome].texto.replace(/\{\{(\w+)\}\}/g, (x, k) => limpa(params[k]));
}

// ---- telefone ----
function normalizaFone(v) {
  let d = String(v == null ? '' : v).replace(/\D/g, '').replace(/^0+/, '');
  if (d.length === 10 || d.length === 11) d = '55' + d;
  if (d.length < 11 || d.length > 15) return null;
  if (d.startsWith('55') && d.length !== 12 && d.length !== 13) return null;
  return d;
}
// 55 71 9XXXX-XXXX e 55 71 XXXX-XXXX são o mesmo celular para a Meta
function chaveFone(d) { return /^55\d{2}9[6-9]\d{7}$/.test(d || '') ? d.slice(0, 4) + d.slice(5) : d; }

// ---- chamadas à Meta ----
const ERROS = {
  190: 'O token do WhatsApp venceu ou foi cancelado. Gere outro na Meta e troque no Render.',
  130429: 'Muitas mensagens em pouco tempo. Aguarde alguns minutos.',
  131026: 'Mensagem não entregue: o número não tem WhatsApp ou não pode receber.',
  131030: 'Número fora da lista de teste da Meta.',
  131031: 'A conta do WhatsApp está bloqueada pela Meta.',
  131042: 'Problema no pagamento da conta do WhatsApp na Meta.',
  131047: 'Passaram 24 horas desde a última mensagem do cliente.',
  131048: 'A Meta limitou os envios deste número (qualidade baixa).',
  131049: 'A Meta decidiu não entregar esta mensagem agora. Tente em outro dia.',
  131056: 'Muitas mensagens para este mesmo cliente. Aguarde alguns minutos.',
  132001: 'O modelo da mensagem ainda não foi aprovado pela Meta.',
  132015: 'A Meta pausou este modelo de mensagem por baixa qualidade.',
  132016: 'A Meta desativou este modelo de mensagem.',
};
function traduzErro(e) {
  if (!e) return 'erro desconhecido';
  const det = (e.error_data && e.error_data.details) || e.error_user_msg || e.message || e.title || '';
  return (ERROS[e.code] || det || 'erro da Meta') + (e.code ? ' (código ' + e.code + ')' : '');
}
class ErroMeta extends Error {}       // a Meta respondeu e recusou
class SemResposta extends Error {}    // não dá para saber se a Meta recebeu
async function chama(caminho, { method = 'GET', json, form, headers, body, prazo = 60000 } = {}) {
  let r, d;
  try {
    r = await fetch(BASE() + caminho, {
      method, signal: AbortSignal.timeout(prazo),
      headers: Object.assign({ Authorization: 'Bearer ' + env('WHATSAPP_TOKEN') }, json ? { 'Content-Type': 'application/json' } : {}, headers || {}),
      body: json ? JSON.stringify(json) : (form || body),
    });
    d = await r.json();
  } catch (e) { throw new SemResposta('Sem resposta da Meta'); }
  if (!r.ok || (d && d.error)) {
    if (r.status >= 500 && !(d && d.error)) throw new SemResposta('A Meta está fora do ar');
    throw new ErroMeta(traduzErro(d && d.error));
  }
  return d;
}
async function sobeMidia(buffer, nome, mime) {
  const f = new FormData();
  f.append('messaging_product', 'whatsapp');
  f.append('type', mime);
  f.append('file', new Blob([buffer], { type: mime }), nome);
  return (await chama('/' + env('WHATSAPP_PHONE_ID') + '/media', { method: 'POST', form: f, prazo: 120000 })).id;
}
const LIMITE_RECEBIDO = 16 * 1024 * 1024;
async function baixaMidia(id) {
  const m = await chama('/' + encodeURIComponent(id));
  if (Number(m.file_size) > LIMITE_RECEBIDO) throw new Error('Arquivo grande demais (acima de 16 MB)');
  const r = await fetch(m.url, { headers: { Authorization: 'Bearer ' + env('WHATSAPP_TOKEN') }, signal: AbortSignal.timeout(60000) });
  if (!r.ok) throw new Error('A Meta não devolveu o arquivo (' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}

// ---- contatos ----
async function pessoaDoFone(chave) {
  if (!chave || chave.length < 12) return null;
  const rows = (await query(
    `select id, celular, telefone from pessoa
      where right(regexp_replace(coalesce(celular,''),'\\D','','g'),8)=$1 or right(regexp_replace(coalesce(telefone,''),'\\D','','g'),8)=$1 limit 50`,
    [chave.slice(-8)])).rows.filter((p) => [p.celular, p.telefone].some((f) => chaveFone(normalizaFone(f)) === chave));
  return rows.length === 1 ? rows[0].id : null; // telefone repetido em vários cadastros: não adivinha
}
// acha (ou cria) o contato pelo telefone e/ou pelo identificador da Meta
async function contatoDe({ fone, usuarioMeta, nome, pessoaId }) {
  const chave = fone ? chaveFone(fone) : null;
  const pessoa = pessoaId || await pessoaDoFone(chave);
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query(`select pg_advisory_xact_lock(hashtext('whatsapp_contato'))`); // dois avisos da Meta ao mesmo tempo
    const rows = (await c.query(
      `select * from whatsapp_contato where chave=$1 or usuario_meta=$2 order by (chave=$1) desc nulls last for update`,
      [chave, usuarioMeta || null])).rows;
    let a = rows[0];
    if (rows[1]) { // a mesma pessoa apareceu antes só pelo telefone e depois só pelo identificador: junta
      const b = rows[1];
      await c.query('update whatsapp_mensagem set contato_id=$1 where contato_id=$2', [a.id, b.id]);
      await c.query('delete from whatsapp_contato where id=$1', [b.id]);
      await c.query(
        `update whatsapp_contato set nao_lidas=nao_lidas+$2, ultima_entrada=greatest(ultima_entrada,$3),
                ultima_msg_em=greatest(ultima_msg_em,$4), saiu_em=coalesce(saiu_em,$5) where id=$1`,
        [a.id, b.nao_lidas, b.ultima_entrada, b.ultima_msg_em, b.saiu_em]);
    }
    if (!a) {
      a = (await c.query('insert into whatsapp_contato (chave, fone, usuario_meta, nome_perfil, pessoa_id) values ($1,$2,$3,$4,$5) returning *',
        [chave, fone || null, usuarioMeta || null, nome || null, pessoa])).rows[0];
    } else {
      a = (await c.query(
        `update whatsapp_contato set chave=coalesce(chave,$2), fone=coalesce(fone,$3), usuario_meta=coalesce($4,usuario_meta),
                nome_perfil=coalesce($5,nome_perfil), pessoa_id=coalesce(pessoa_id,$6) where id=$1 returning *`,
        [a.id, chave, fone || null, usuarioMeta || null, nome || null, pessoa])).rows[0];
    }
    await c.query('commit');
    return a;
  } catch (e) { await c.query('rollback').catch(() => {}); throw e; } finally { c.release(); }
}

// ---- envio ----
// Grava a mensagem ANTES de chamar a Meta: se o servidor cair no meio, fica o rastro.
async function envia(contato, { tipo, texto, modelo, params, arquivo, borderoId, user }) {
  const m = (await query(
    `insert into whatsapp_mensagem (contato_id, entrada, tipo, texto, modelo, arquivo_nome, arquivo_mime, situacao, bordero_id, criado_por)
     values ($1,false,$2,$3,$4,$5,$6,'enviando',$7,$8) returning id`,
    [contato.id, tipo, texto || null, modelo || null, arquivo ? arquivo.nome : null, arquivo ? arquivo.mime : null,
     borderoId || null, (user && user.nome) || null])).rows[0];
  await query('update whatsapp_contato set ultima_msg_em=now() where id=$1', [contato.id]);
  let entregando = false;
  try {
    const corpo = { messaging_product: 'whatsapp', recipient_type: 'individual', type: modelo ? 'template' : tipo, biz_opaque_callback_data: 'neg:' + m.id };
    if (contato.fone) corpo.to = '+' + contato.fone; else corpo.recipient = contato.usuario_meta;
    let midia = null;
    if (arquivo) {
      await query('insert into whatsapp_arquivo (mensagem_id, conteudo) values ($1,$2)', [m.id, arquivo.buffer]);
      midia = await sobeMidia(arquivo.buffer, arquivo.nome, arquivo.mime);
    }
    if (modelo) {
      corpo.template = { name: modelo, language: { code: 'pt_BR' }, components: [
        { type: 'header', parameters: [{ type: 'document', document: { id: midia, filename: arquivo.nome } }] },
        { type: 'body', parameters: Object.keys(MODELOS[modelo].exemplo).map((k) => ({ type: 'text', parameter_name: k, text: limpa(params[k]) })) },
      ] };
    } else if (tipo === 'text') corpo.text = { body: texto, preview_url: false };
    else if (tipo === 'image') corpo.image = Object.assign({ id: midia }, texto ? { caption: texto } : {});
    else corpo.document = Object.assign({ id: midia, filename: arquivo.nome }, texto ? { caption: texto } : {});
    entregando = true;
    const r = await chama('/' + env('WHATSAPP_PHONE_ID') + '/messages', { method: 'POST', json: corpo });
    // a confirmação de entrega pode chegar antes desta linha: não volta a situação para trás
    await query(
      `update whatsapp_mensagem set wamid=coalesce(wamid,$2), midia_id=$3, situacao=case when situacao='enviando' then 'aceito' else situacao end where id=$1`,
      [m.id, r.messages && r.messages[0] && r.messages[0].id, midia]);
    return m.id;
  } catch (e) {
    const incerto = entregando && !(e instanceof ErroMeta);
    const erro = incerto ? 'A Meta não respondeu: pode ter sido enviada. Confira a situação antes de mandar de novo.' : e.message;
    await query(`update whatsapp_mensagem set situacao=$2, erro=$3 where id=$1 and situacao='enviando'`,
      [m.id, incerto ? 'incerto' : 'falhou', erro]).catch(() => {});
    const err = new Error(erro); err.mensagemId = m.id; err.incerto = incerto; throw err;
  }
}

// ---- o que a Meta avisa (webhook) ----
function assinaturaOk(raw, cabecalho) {
  const seg = env('WHATSAPP_APP_SECRET');
  if (!seg || !Buffer.isBuffer(raw)) return false;
  const a = Buffer.from('sha256=' + crypto.createHmac('sha256', seg).update(raw).digest('hex'));
  const b = Buffer.from(String(cabecalho || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const SITUACAO = { sent: 'enviado', delivered: 'entregue', read: 'lido', played: 'lido', failed: 'falhou' };
const ORDEM = { enviando: 0, incerto: 0, aceito: 1, enviado: 2, falhou: 3, entregue: 4, lido: 5 };
async function recebeSituacao(s) {
  const nova = SITUACAO[s.status];
  if (!nova) return;
  const meu = /^neg:(\d+)$/.exec(s.biz_opaque_callback_data || '');
  const menores = Object.keys(ORDEM).filter((k) => ORDEM[k] < ORDEM[nova]);
  const quando = new Date(Number(s.timestamp) * 1000 || Date.now());
  // os avisos podem chegar repetidos ou fora de ordem: só anda para a frente
  await query(
    `update whatsapp_mensagem set wamid=coalesce(wamid,$1),
            situacao=case when situacao = any($3::text[]) then $4 else situacao end,
            erro=case when situacao = any($3::text[]) then $5 else erro end,
            entregue_em=case when $4 in ('entregue','lido') then coalesce(least(entregue_em,$6::timestamptz),$6) else entregue_em end,
            lido_em=case when $4='lido' then coalesce(lido_em,$6) else lido_em end
      where not entrada and (wamid=$1 or ($2::bigint is not null and id=$2))`,
    [s.id, meu ? meu[1] : null, menores, nova, nova === 'falhou' ? traduzErro((s.errors || [])[0]) : null, quando]);
}
function leMensagem(m) {
  const t = m.type, x = m[t] || {};
  if (t === 'text') return { texto: x.body };
  if (t === 'button') return { texto: x.text };
  if (t === 'interactive') return { texto: ((x.button_reply || x.list_reply || {}).title) || '[resposta]' };
  if (['image', 'document', 'audio', 'video', 'sticker'].includes(t)) return { texto: x.caption, midia: x.id, mime: x.mime_type, nome: x.filename };
  if (t === 'location') return { texto: '📍 ' + [x.name, x.address, x.latitude + ',' + x.longitude].filter(Boolean).join(' · ') };
  if (t === 'contacts') return { texto: '👤 ' + (m.contacts || []).map((c) => [(c.name || {}).formatted_name, ((c.phones || [])[0] || {}).phone].filter(Boolean).join(' ')).join('; ') };
  if (t === 'reaction') return x.emoji ? { texto: 'Reagiu com ' + x.emoji } : null;
  if (t === 'system') return { texto: x.body || '[aviso do WhatsApp]' };
  return { texto: '[mensagem de um tipo que o WhatsApp não repassa ao sistema]' };
}
async function recebeMensagem(m, contatos) {
  const c = leMensagem(m);
  if (!c) return;
  const perfil = contatos.find((k) => (m.from && k.wa_id === m.from) || (m.from_user_id && k.user_id === m.from_user_id)) || {};
  const fone = m.from ? String(m.from).replace(/\D/g, '') : null, usuarioMeta = m.from_user_id || perfil.user_id || null;
  if (!fone && !usuarioMeta) return;
  const contato = await contatoDe({ fone, usuarioMeta, nome: perfil.profile && perfil.profile.name });
  const quando = new Date(Number(m.timestamp) * 1000 || Date.now());
  const sair = c.texto && /^\s*(sair|parar|pare|stop|descadastrar)\s*[.!]*\s*$/i.test(c.texto);
  // mensagem e contador juntos: se algo falhar, a Meta manda de novo e nada fica pela metade
  const r = await query(
    `with nova as (
       insert into whatsapp_mensagem (contato_id, entrada, wamid, tipo, texto, arquivo_nome, arquivo_mime, midia_id, criado_em)
       values ($1,true,$2,$3,$4,$5,$6,$7,$8) on conflict (wamid) do nothing returning id),
     conta as (
       update whatsapp_contato set nao_lidas=nao_lidas+1, ultima_entrada=greatest(ultima_entrada,$8), ultima_msg_em=greatest(ultima_msg_em,$8),
              saiu_em=case when $9 then coalesce(saiu_em,now()) else saiu_em end
        where id=$1 and exists (select 1 from nova))
     select id from nova`,
    [contato.id, m.id, m.type, c.texto || null, c.nome || null, c.mime || null, c.midia || null, quando, !!sair]);
  if (r.rows[0] && c.midia) guardaMidia(r.rows[0].id, c.midia).catch((e) => console.error('[whatsapp] mídia', e.message)); // sem segurar a resposta à Meta
}
async function guardaMidia(mensagemId, midiaId) {
  const buf = await baixaMidia(midiaId);
  await query('insert into whatsapp_arquivo (mensagem_id, conteudo) values ($1,$2) on conflict do nothing', [mensagemId, buf]);
  return buf;
}
async function recebe(corpo) {
  for (const ent of corpo.entry || []) for (const ch of ent.changes || []) {
    const v = ch.value || {};
    if (ch.field !== 'messages' || String((v.metadata || {}).phone_number_id) !== env('WHATSAPP_PHONE_ID')) continue;
    for (const m of v.messages || []) await recebeMensagem(m, v.contacts || []);
    for (const s of v.statuses || []) await recebeSituacao(s);
  }
}

// ---- cadastro dos modelos na Meta ----
async function modelosNaMeta() {
  const d = await chama('/' + env('WHATSAPP_WABA_ID') + '/message_templates?fields=name,status,category,language,rejected_reason&limit=200');
  return Object.keys(MODELOS).map((nome) => {
    const t = (d.data || []).find((x) => x.name === nome && x.language === 'pt_BR');
    return { nome, texto: MODELOS[nome].texto, situacao: t ? t.status : null, categoria: t ? t.category : null, motivo: t && t.rejected_reason !== 'NONE' ? t.rejected_reason : null };
  });
}
async function criaModelo(nome, pdfExemplo) {
  const m = MODELOS[nome];
  const s = await chama('/' + env('WHATSAPP_APP_ID') + '/uploads?file_name=exemplo.pdf&file_type=application/pdf&file_length=' + pdfExemplo.length, { method: 'POST' });
  const up = await chama('/' + s.id, { method: 'POST', headers: { Authorization: 'OAuth ' + env('WHATSAPP_TOKEN'), file_offset: '0' }, body: pdfExemplo });
  return chama('/' + env('WHATSAPP_WABA_ID') + '/message_templates', { method: 'POST', json: {
    name: nome, language: 'pt_BR', category: 'UTILITY', parameter_format: 'NAMED',
    components: [
      { type: 'HEADER', format: 'DOCUMENT', example: { header_handle: [up.h] } },
      { type: 'BODY', text: m.texto, example: { body_text_named_params: Object.entries(m.exemplo).map(([param_name, example]) => ({ param_name, example })) } },
      { type: 'FOOTER', text: RODAPE },
    ] } });
}

// PDFs enviados podem ser gerados de novo pelo sistema: depois de 60 dias saem do banco.
// Os arquivos que o cliente mandou ficam guardados.
async function limpaEnviados() {
  await query(`delete from whatsapp_arquivo a using whatsapp_mensagem m where m.id=a.mensagem_id and not m.entrada and m.criado_em < now() - interval '60 days'`);
}

module.exports = { MODELOS, ligado, faltam, env, chama, normalizaFone, chaveFone, contatoDe, envia, textoDoModelo, assinaturaOk, recebe, guardaMidia, modelosNaMeta, criaModelo, limpaEnviados };
