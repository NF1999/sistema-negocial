'use strict';
// Upload de anexos para o Google Drive via OAuth (conta do próprio usuário).
// Arquivos ficam no Drive do usuário, no nome dele (sem o limite de conta de serviço).
// Configurado por 2 variáveis de ambiente (no Render):
//   GOOGLE_OAUTH_CLIENT_ID     -> Client ID do OAuth (tipo "Aplicativo da Web")
//   GOOGLE_OAUTH_CLIENT_SECRET -> Client secret
// O refresh token e a pasta raiz do app ficam guardados no banco (app_config),
// preenchidos na primeira autorização em /api/agenda/drive-oauth/start.
const { google } = require('googleapis');
const { Readable } = require('stream');
const { query } = require('./db');

const REDIRECT_PATH = '/api/agenda/drive-oauth/callback';
const ROOT_NAME = 'Negocial — Anexos';
const SCOPES = ['https://www.googleapis.com/auth/drive.file'];

function baseUrl() { return String(process.env.APP_URL || 'https://sistema-negocial.onrender.com').replace(/\/+$/, ''); }
function redirectUri() { return baseUrl() + REDIRECT_PATH; }
function temClient() { return !!(process.env.GOOGLE_OAUTH_CLIENT_ID && process.env.GOOGLE_OAUTH_CLIENT_SECRET); }
function oauth() { return new google.auth.OAuth2(process.env.GOOGLE_OAUTH_CLIENT_ID, process.env.GOOGLE_OAUTH_CLIENT_SECRET, redirectUri()); }

async function cfgGet(k) { const r = await query('select valor from app_config where chave=$1', [k]); return r.rows[0] ? r.rows[0].valor : null; }
async function cfgSet(k, v) { await query('insert into app_config(chave,valor) values($1,$2) on conflict(chave) do update set valor=excluded.valor', [k, v]); }

// está pronto para subir arquivos? (tem client + já autorizou)
async function configurado() { return temClient() && !!(await cfgGet('gdrive_refresh_token')); }

// URL de consentimento (uma vez) para autorizar a conta do usuário
function authUrl(state) { return oauth().generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES, state }); }

// troca o código do callback por tokens e guarda o refresh token
async function trocarCodigo(code) {
  const c = oauth();
  const { tokens } = await c.getToken(code);
  if (tokens.refresh_token) await cfgSet('gdrive_refresh_token', tokens.refresh_token);
  return !!tokens.refresh_token;
}

async function cliente() {
  const rt = await cfgGet('gdrive_refresh_token');
  if (!rt) throw new Error('Google Drive ainda não autorizado');
  const c = oauth();
  c.setCredentials({ refresh_token: rt });
  return google.drive({ version: 'v3', auth: c });
}

// pasta raiz do app no Drive do usuário (criada no 1º uso); id guardado no banco
let _rootId = null;
async function rootId(drive) {
  if (_rootId) return _rootId;
  const saved = await cfgGet('gdrive_root_folder_id');
  if (saved) { _rootId = saved; return saved; }
  const nova = await drive.files.create({ requestBody: { name: ROOT_NAME, mimeType: 'application/vnd.google-apps.folder' }, fields: 'id' });
  await cfgSet('gdrive_root_folder_id', nova.data.id);
  _rootId = nova.data.id;
  return _rootId;
}

// subpasta (por nome) dentro da raiz; cacheia
const _sub = new Map();
async function subpastaId(drive, root, nome) {
  if (!nome) return root;
  // caminho com "/" = pastas aninhadas (ex.: "Conciliação bancária/2026-12 01 a 10")
  const partes = String(nome).split('/').map(x => x.trim()).filter(Boolean);
  if (partes.length > 1) {
    let pai = root;
    for (const p of partes) pai = await subpastaUnica(drive, pai, p, pai === root ? p : pai + '/' + p);
    return pai;
  }
  return subpastaUnica(drive, root, partes[0], partes[0]);
}
async function subpastaUnica(drive, root, nome, chaveCache) {
  const chave = String(nome).trim();
  if (_sub.has(chaveCache)) return _sub.get(chaveCache);
  const q = `name='${chave.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${root}' in parents and trashed=false`;
  const achou = await drive.files.list({ q, fields: 'files(id)', pageSize: 1 });
  let id = achou.data.files && achou.data.files[0] && achou.data.files[0].id;
  if (!id) {
    const nova = await drive.files.create({ requestBody: { name: chave, mimeType: 'application/vnd.google-apps.folder', parents: [root] }, fields: 'id' });
    id = nova.data.id;
  }
  _sub.set(chaveCache, id);
  return id;
}

// faz upload de um arquivo; retorna { id, link, nome }
async function uploadArquivo(buffer, nome, mimetype, pasta) {
  if (!temClient()) throw new Error('Google Drive (OAuth) não configurado no servidor');
  const drive = await cliente();
  const root = await rootId(drive);
  const parent = await subpastaId(drive, root, pasta);
  const r = await drive.files.create({
    requestBody: { name: nome || 'anexo', parents: [parent] },
    media: { mimeType: mimetype || 'application/octet-stream', body: Readable.from(buffer) },
    fields: 'id, name, webViewLink'
  });
  return { id: r.data.id, link: r.data.webViewLink, nome: r.data.name, pastaId: parent };
}

module.exports = { configurado, temClient, authUrl, trocarCodigo, uploadArquivo, redirectUri };
