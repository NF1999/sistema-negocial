'use strict';
// Integração própria do app com o Google Drive (OAuth 2.0, server-side).
// Guarda o refresh_token em app_config e cria pastas/arquivos por cedente.
const express = require('express');
const { query } = require('../db');
const { fmtDoc, soDigitos } = require('../formato');
const { exigeLogin, exigeDiretoria } = require('../auth');
const auth = require('../auth');
const router = express.Router();

const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
// drive.file: o app só enxerga os arquivos/pastas que ele mesmo cria (escopo não-restrito)
const SCOPE = 'https://www.googleapis.com/auth/drive.file openid email';
const ROOT_NAME = 'Negocial — Sistema';

function cfg() {
  return {
    id: process.env.GOOGLE_CLIENT_ID || '',
    secret: process.env.GOOGLE_CLIENT_SECRET || '',
    redirect: process.env.GOOGLE_REDIRECT_URI || 'https://sistema-negocial.onrender.com/api/google/callback'
  };
}
async function getCfgVal(chave) {
  const r = (await query(`select valor from app_config where chave=$1`, [chave])).rows[0];
  return r ? r.valor : null;
}
async function setCfgVal(chave, valor) {
  await query(`insert into app_config(chave,valor) values ($1,$2)
               on conflict (chave) do update set valor=excluded.valor`, [chave, valor]);
}

// ----- token em memória com validade -----
// Quando o Google recusa o refresh_token (invalid_grant: expirou ou foi revogado), o sistema
// marca 'google_expirado' e devolve sempre a mesma mensagem; a tela reconhece e oferece "Reconectar".
const MSG_EXPIRADO = 'A conexão com o Google Drive expirou. Clique em "Reconectar Google Drive" para autorizar de novo.';
let _tok = { access: '', exp: 0 };
async function accessToken() {
  if (_tok.access && Date.now() < _tok.exp - 60000) return _tok.access;
  const c = cfg();
  const refresh = await getCfgVal('google_refresh_token');
  if (!c.id || !c.secret) throw new Error('Google não configurado (GOOGLE_CLIENT_ID/SECRET ausentes)');
  if (!refresh) throw new Error('Google Drive não conectado');
  const body = new URLSearchParams({
    client_id: c.id, client_secret: c.secret, refresh_token: refresh, grant_type: 'refresh_token'
  });
  const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  const j = await r.json();
  if (!j.access_token) {
    if (j.error === 'invalid_grant') {
      try { await setCfgVal('google_expirado', new Date().toISOString()); } catch (e) {}
      const e = new Error(MSG_EXPIRADO); e.codigo = 'GDRIVE_EXPIRADO'; throw e;
    }
    throw new Error('Falha ao renovar token: ' + (j.error_description || j.error || 'desconhecido'));
  }
  _tok = { access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return _tok.access;
}

// ----- OAuth: iniciar e callback (navegação do browser, sem Bearer) -----
router.get('/connect', async (req, res) => {
  if (!(await auth.diretoriaPelaQuery(req))) return res.status(403).send('Entre no sistema como Diretoria e clique em "Conectar Google Drive" por lá.');
  const c = cfg();
  if (!c.id) return res.status(500).send('Google não configurado. Defina GOOGLE_CLIENT_ID e GOOGLE_CLIENT_SECRET no Render.');
  const u = new URL(AUTH_URL);
  u.searchParams.set('client_id', c.id);
  u.searchParams.set('redirect_uri', c.redirect);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('scope', SCOPE);
  u.searchParams.set('access_type', 'offline');
  u.searchParams.set('prompt', 'consent');
  u.searchParams.set('include_granted_scopes', 'true');
  u.searchParams.set('state', await auth.estadoOAuth());
  res.redirect(u.toString());
});

router.get('/callback', async (req, res) => {
  try {
    const c = cfg();
    const code = req.query.code;
    if (!code) return res.redirect('/?gdrive=erro');
    if (!(await auth.confereEstadoOAuth(req.query.state))) return res.redirect('/?gdrive=erro');
    const body = new URLSearchParams({
      code, client_id: c.id, client_secret: c.secret, redirect_uri: c.redirect, grant_type: 'authorization_code'
    });
    const r = await fetch(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body });
    const j = await r.json();
    if (!j.access_token) return res.redirect('/?gdrive=erro');
    if (j.refresh_token) await setCfgVal('google_refresh_token', j.refresh_token);
    await query(`delete from app_config where chave='google_expirado'`);
    _tok = { access: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
    // descobre o e-mail da conta conectada
    let email = '';
    try {
      const ui = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', { headers: { Authorization: 'Bearer ' + j.access_token } });
      const uj = await ui.json(); email = uj.email || '';
    } catch (e) {}
    if (email) await setCfgVal('google_email', email);
    await setCfgVal('google_connected_at', new Date().toISOString());
    res.redirect('/?gdrive=ok');
  } catch (err) {
    res.redirect('/?gdrive=erro');
  }
});

// ----- status / desconectar -----
router.get('/status', exigeLogin, async (req, res) => {
  try {
    const c = cfg();
    const refresh = await getCfgVal('google_refresh_token');
    // testa de verdade se o token ainda vale (usa o token em memória quando houver)
    let expirado = false;
    if (refresh && c.id && c.secret) {
      try { await accessToken(); } catch (e) { expirado = e.codigo === 'GDRIVE_EXPIRADO'; }
    }
    res.json({
      configurado: !!(c.id && c.secret),
      conectado: !!refresh && !expirado,
      expirado,
      email: (await getCfgVal('google_email')) || '',
      desde: (await getCfgVal('google_connected_at')) || '',
      redirect: c.redirect
    });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

router.post('/disconnect', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    await query(`delete from app_config where chave in ('google_refresh_token','google_email','google_connected_at','google_expirado')`);
    _tok = { access: '', exp: 0 };
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ----- helpers de pasta/arquivo (escopo drive.file) -----
async function driveFind(q) {
  const tok = await accessToken();
  const u = new URL(DRIVE + '/files');
  u.searchParams.set('q', q);
  u.searchParams.set('fields', 'files(id,name)');
  u.searchParams.set('spaces', 'drive');
  const r = await fetch(u, { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json();
  return (j.files || []);
}
async function driveCreateFolder(name, parentId) {
  const tok = await accessToken();
  const meta = { name, mimeType: 'application/vnd.google-apps.folder' };
  if (parentId) meta.parents = [parentId];
  const r = await fetch(DRIVE + '/files?fields=id,name', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: JSON.stringify(meta)
  });
  return r.json();
}
async function ensureFolder(name, parentId) {
  const safe = String(name).replace(/'/g, "\\'");
  const q = `mimeType='application/vnd.google-apps.folder' and trashed=false and name='${safe}'` + (parentId ? ` and '${parentId}' in parents` : '');
  const found = await driveFind(q);
  if (found.length) return found[0];
  return driveCreateFolder(name, parentId);
}
async function rootFolder() {
  const found = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='${ROOT_NAME}'`);
  if (found.length) return found[0];
  return driveCreateFolder(ROOT_NAME, null);
}
// Estrutura aprovada pelo Leo: 6 pastas-raiz dentro de "Negocial — Sistema".
// Por cedente -> subpasta em "Documentos dos cedentes"; por sacado -> subpasta em "Consultas de crédito".
const ROOT_SUBS = ['Consultas de crédito', 'Documentos dos cedentes', 'Contratos assinados', 'Borderôs', 'Notas fiscais', 'Impostos e conciliação'];
// cria (ou acha) a raiz e as 6 subpastas; devolve { root, subs: {nome: folder} }
async function ensureTree() {
  const root = await rootFolder();
  const subs = {};
  for (const name of ROOT_SUBS) subs[name] = await ensureFolder(name, root.id);
  return { root, subs };
}
function labelPessoa(nome, doc) { return doc ? (String(nome) + ' — ' + String(fmtDoc(doc))) : String(nome); }
// Acha a pasta de uma pessoa sem depender de maiúsculas/acentos nem do formato do CPF/CNPJ
// (pastas antigas foram criadas com o nome como estava e o documento sem pontos).
function normNome(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); }
async function driveSubpastas(parentId) {
  const tok = await accessToken();
  const out = [];
  let page = '';
  for (let i = 0; i < 20; i++) {
    const u = new URL(DRIVE + '/files');
    u.searchParams.set('q', `mimeType='application/vnd.google-apps.folder' and trashed=false and '${parentId}' in parents`);
    u.searchParams.set('fields', 'nextPageToken,files(id,name)');
    u.searchParams.set('pageSize', '1000');
    u.searchParams.set('spaces', 'drive');
    if (page) u.searchParams.set('pageToken', page);
    const r = await fetch(u, { headers: { Authorization: 'Bearer ' + tok } });
    const j = await r.json();
    out.push(...(j.files || []));
    if (!j.nextPageToken) break;
    page = j.nextPageToken;
  }
  return out;
}
async function achaPastaPessoa(nome, doc, parentId) {
  const exato = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='${String(labelPessoa(nome, doc)).replace(/'/g, "\\'")}' and '${parentId}' in parents`);
  if (exato.length) return exato[0];
  const dig = soDigitos(doc);
  const alvoNome = normNome(nome);
  const todas = await driveSubpastas(parentId);
  if (dig.length >= 11) {
    const porDoc = todas.find(f => { const i = f.name.lastIndexOf(' — '); return i >= 0 && soDigitos(f.name.slice(i + 3)) === dig; });
    if (porDoc) return porDoc;
  }
  return todas.find(f => { const i = f.name.lastIndexOf(' — '); return normNome(i >= 0 ? f.name.slice(0, i) : f.name) === alvoNome && (!dig || i < 0 || soDigitos(f.name.slice(i + 3)) === dig); }) || null;
}
async function garantePastaPessoa(nome, doc, parentId) {
  return (await achaPastaPessoa(nome, doc, parentId)) || driveCreateFolder(labelPessoa(nome, doc), parentId);
}
// pasta do cedente dentro de "Documentos dos cedentes"
// Toda pasta de cedente/sacado tem dentro uma subpasta "Consultas" (consultas Serasa do Geraldo e as anexadas à mão),
// separada dos documentos obrigatórios. Criada sempre que a pasta da pessoa é aberta ou usada.
const SUB_CONSULTAS = 'Consultas';
async function comConsultas(pasta) {
  const consultas = await ensureFolder(SUB_CONSULTAS, pasta.id);
  pasta.consultas = consultas;
  return pasta;
}
async function pastaCedente(nome, doc) {
  const { subs } = await ensureTree();
  return comConsultas(await garantePastaPessoa(nome, doc, subs['Documentos dos cedentes'].id));
}
// pasta do sacado (consultas do Geraldo) dentro de "Consultas de crédito"
async function pastaSacado(nome, doc) {
  const { subs } = await ensureTree();
  return comConsultas(await garantePastaPessoa(nome, doc, subs['Consultas de crédito'].id));
}

// GET /cedente-contrato?nome=&doc= -> procura o contrato já arquivado na pasta do cedente
// (nunca cria nada; devolve {none:true} se não achar ou se o Drive não estiver conectado)
router.get('/cedente-contrato', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.query.nome || '').trim();
    const doc = String(req.query.doc || '').trim();
    if (!nome) return res.json({ none: true });
    const refresh = await getCfgVal('google_refresh_token');
    if (!refresh) return res.json({ none: true, motivo: 'nao_conectado' });
    const esc = s => String(s).replace(/'/g, "\\'");
    const roots = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='${esc(ROOT_NAME)}'`);
    if (!roots.length) return res.json({ none: true });
    // "Documentos dos cedentes" dentro da raiz
    const docCed = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='Documentos dos cedentes' and '${roots[0].id}' in parents`);
    if (!docCed.length) return res.json({ none: true });
    const pasta = await achaPastaPessoa(nome, doc, docCed[0].id);
    if (!pasta) return res.json({ none: true });
    const files = await driveFind(`trashed=false and name contains 'ontrato' and '${pasta.id}' in parents`);
    if (!files.length) return res.json({ none: true });
    const f = files[0];
    res.json({ link: 'https://drive.google.com/file/d/' + f.id + '/view', nome: f.name });
  } catch (err) { res.json({ none: true }); }
});

// GET /cedente-arquivos?nome=&doc= -> lista os arquivos da pasta do cedente (Documentos do cedente)
// Não cria nada; devolve {conectado:false} ou {pasta:null} se a pasta ainda não existir.
async function driveListarPasta(folderId) {
  const tok = await accessToken();
  const u = new URL(DRIVE + '/files');
  u.searchParams.set('q', `trashed=false and '${folderId}' in parents`);
  u.searchParams.set('fields', 'files(id,name,mimeType,modifiedTime,size)');
  u.searchParams.set('orderBy', 'folder,modifiedTime desc');
  u.searchParams.set('spaces', 'drive');
  const r = await fetch(u, { headers: { Authorization: 'Bearer ' + tok } });
  const j = await r.json();
  return (j.files || []);
}
router.get('/cedente-arquivos', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.query.nome || '').trim();
    const doc = String(req.query.doc || '').trim();
    if (!nome) return res.json({ arquivos: [] });
    const refresh = await getCfgVal('google_refresh_token');
    if (!refresh) return res.json({ conectado: false, arquivos: [] });
    const esc = s => String(s).replace(/'/g, "\\'");
    const roots = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='${esc(ROOT_NAME)}'`);
    if (!roots.length) return res.json({ conectado: true, pasta: null, arquivos: [] });
    const docCed = await driveFind(`mimeType='application/vnd.google-apps.folder' and trashed=false and name='Documentos dos cedentes' and '${roots[0].id}' in parents`);
    if (!docCed.length) return res.json({ conectado: true, pasta: null, arquivos: [] });
    const pasta = await achaPastaPessoa(nome, doc, docCed[0].id);
    if (!pasta) return res.json({ conectado: true, pasta: null, arquivos: [] });
    const folderId = pasta.id;
    const raw = await driveListarPasta(folderId);
    const isFolder = m => m === 'application/vnd.google-apps.folder';
    const arquivos = raw.map(f => ({
      id: f.id, nome: f.name, pasta: isFolder(f.mimeType),
      modificado: f.modifiedTime || null, tamanho: f.size ? Number(f.size) : null,
      link: isFolder(f.mimeType)
        ? 'https://drive.google.com/drive/folders/' + f.id
        : 'https://drive.google.com/file/d/' + f.id + '/view'
    }));
    res.json({ conectado: true, pasta_link: 'https://drive.google.com/drive/folders/' + folderId, arquivos });
  } catch (err) { res.status(400).json({ error: String(err.message || err), arquivos: [] }); }
});

// GET /cedente-pasta?nome=&doc= -> GARANTE a pasta do cedente (cria se não existir) e devolve o link
router.get('/cedente-pasta', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.query.nome || '').trim();
    const doc = String(req.query.doc || '').trim();
    if (!nome) return res.status(400).json({ error: 'Informe o cedente' });
    const refresh = await getCfgVal('google_refresh_token');
    if (!refresh) return res.status(400).json({ error: 'Google Drive não está conectado', nao_conectado: true });
    const folder = await pastaCedente(nome, doc);
    res.json({ ok: true, link: 'https://drive.google.com/drive/folders/' + folder.id, nome: folder.name });
  } catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

// GET /sacado-pasta?nome=&doc= -> GARANTE a pasta do sacado em "Consultas de crédito" (cria se não existir)
// É a mesma pasta onde o Geraldo arquiva as consultas Serasa do sacado; o Leo anexa ali consultas próprias ou de terceiros.
router.get('/sacado-pasta', exigeLogin, async (req, res) => {
  try {
    const nome = String(req.query.nome || '').trim();
    const doc = String(req.query.doc || '').trim();
    if (!nome) return res.status(400).json({ error: 'Informe o sacado' });
    const refresh = await getCfgVal('google_refresh_token');
    if (!refresh) return res.status(400).json({ error: 'Google Drive não está conectado', nao_conectado: true });
    const folder = await pastaSacado(nome, doc);
    res.json({ ok: true, link: 'https://drive.google.com/drive/folders/' + folder.id, nome: folder.name });
  } catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

// GET /arvore -> garante a estrutura de pastas e devolve os links de cada uma (para o ícone do Drive)
router.get('/arvore', exigeLogin, async (req, res) => {
  try {
    const refresh = await getCfgVal('google_refresh_token');
    if (!refresh) return res.json({ conectado: false });
    const { root, subs } = await ensureTree();
    const pastas = ROOT_SUBS.map(n => ({ nome: n, link: 'https://drive.google.com/drive/folders/' + subs[n].id }));
    res.json({ conectado: true, raiz: 'https://drive.google.com/drive/folders/' + root.id, pastas });
  } catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

// GET /test -> cria a estrutura inteira e devolve o link da raiz (prova de conexão)
router.get('/test', exigeLogin, async (req, res) => {
  try {
    const { root } = await ensureTree();
    res.json({ ok: true, root, link: 'https://drive.google.com/drive/folders/' + root.id });
  } catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

module.exports = router;
module.exports.accessToken = accessToken;
module.exports.MSG_EXPIRADO = MSG_EXPIRADO;
module.exports.ensureTree = ensureTree;
module.exports.pastaCedente = pastaCedente;
module.exports.pastaSacado = pastaSacado;
module.exports.ensureFolder = ensureFolder;

// ----- upload de um arquivo (bytes) numa pasta do Drive; devolve {id, name, link} -----
async function uploadNaPasta(folderId, buffer, nome, mime) {
  const tok = await accessToken();
  const bound = 'negocial' + Date.now();
  const meta = JSON.stringify({ name: nome, parents: [folderId] });
  const body = Buffer.concat([
    Buffer.from(`--${bound}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bound}\r\nContent-Type: ${mime}\r\n\r\n`),
    buffer,
    Buffer.from(`\r\n--${bound}--`),
  ]);
  const r = await fetch(UPLOAD + '/files?uploadType=multipart&fields=id,name,webViewLink', {
    method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'multipart/related; boundary=' + bound }, body,
  });
  const j = await r.json();
  if (!j.id) throw new Error('Falha ao enviar ao Drive: ' + ((j.error && j.error.message) || 'desconhecido'));
  return { id: j.id, name: j.name, link: j.webViewLink || ('https://drive.google.com/file/d/' + j.id + '/view') };
}
// Arquiva uma consulta de crédito na subpasta "Consultas" da pasta do cliente:
// sacado -> "Consultas de crédito/<nome — doc>/Consultas"; cedente -> "Documentos dos cedentes/<nome — doc>/Consultas".
async function arquivaConsulta(papel, nome, doc, buffer, nomeArquivo, mime) {
  const pasta = papel === 'cedente' ? await pastaCedente(nome, doc) : await pastaSacado(nome, doc);
  const destino = pasta.consultas || pasta;
  const f = await uploadNaPasta(destino.id, buffer, nomeArquivo, mime || 'application/pdf');
  return { ...f, pasta_link: 'https://drive.google.com/drive/folders/' + destino.id };
}
module.exports.uploadNaPasta = uploadNaPasta;
// ----- Uma vez só (pedido do Leo, 10/12): cria "Consultas" em todas as pastas de cedente e de sacado que já existem
// e move para lá as consultas Serasa que o sistema já tinha gravado (arquivos "Serasa …" na raiz da pasta da pessoa).
// Marca app_config 'drive_consultas_ok' ao terminar; se o Drive não estiver conectado ou falhar, tenta no próximo início.
async function driveMover(fileId, de, para) {
  const tok = await accessToken();
  const u = new URL(DRIVE + '/files/' + fileId);
  u.searchParams.set('addParents', para);
  u.searchParams.set('removeParents', de);
  u.searchParams.set('fields', 'id');
  const r = await fetch(u, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: '{}' });
  if (!r.ok) throw new Error('mover ' + fileId + ': HTTP ' + r.status);
}
async function criaConsultasExistentes() {
  if (await getCfgVal('drive_consultas_ok')) return null;
  if (!(await getCfgVal('google_refresh_token'))) return null;
  const { subs } = await ensureTree();
  const tot = { pastas: 0, movidos: 0 };
  for (const raiz of ['Documentos dos cedentes', 'Consultas de crédito']) {
    for (const pessoa of await driveSubpastas(subs[raiz].id)) {
      const consultas = await ensureFolder(SUB_CONSULTAS, pessoa.id);
      tot.pastas++;
      for (const f of await driveListarPasta(pessoa.id)) {
        if (f.mimeType !== 'application/vnd.google-apps.folder' && /^Serasa /i.test(f.name)) {
          await driveMover(f.id, pessoa.id, consultas.id); tot.movidos++;
        }
      }
    }
  }
  await setCfgVal('drive_consultas_ok', new Date().toISOString() + ' pastas=' + tot.pastas + ' movidos=' + tot.movidos);
  return tot;
}
module.exports.criaConsultasExistentes = criaConsultasExistentes;

module.exports.arquivaConsulta = arquivaConsulta;

// Move uma pasta/arquivo para outro pai (tira de todos os pais atuais) e, se pedido, renomeia.
async function driveMoverRenomear(fileId, novoPai, novoNome) {
  const tok = await accessToken();
  const g = await fetch(DRIVE + '/files/' + fileId + '?fields=parents', { headers: { Authorization: 'Bearer ' + tok } });
  if (!g.ok) throw new Error('ler pasta ' + fileId + ': HTTP ' + g.status);
  const pais = ((await g.json()).parents || []).filter(p => p !== novoPai);
  const u = new URL(DRIVE + '/files/' + fileId);
  if (novoPai) u.searchParams.set('addParents', novoPai);
  if (pais.length) u.searchParams.set('removeParents', pais.join(','));
  u.searchParams.set('fields', 'id');
  const r = await fetch(u, { method: 'PATCH', headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify(novoNome ? { name: novoNome } : {}) });
  if (!r.ok) throw new Error('mover/renomear ' + fileId + ': HTTP ' + r.status);
}
module.exports.driveMoverRenomear = driveMoverRenomear;
