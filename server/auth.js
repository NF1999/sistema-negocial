'use strict';
// Autenticação sem dependências externas: senha via scrypt, token via HMAC-SHA256.
const crypto = require('crypto');
const { query } = require('./db');

// ---- senha (8 dígitos numéricos) ----
function senhaValida(s) { return /^[0-9]{8}$/.test(String(s || '')); }

function hashSenha(senha, salt) {
  salt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(senha), salt, 32).toString('hex');
  return { hash, salt };
}
function verificaSenha(senha, hash, salt) {
  if (!hash || !salt) return false;
  const h = crypto.scryptSync(String(senha), salt, 32).toString('hex');
  const a = Buffer.from(h, 'hex'), b = Buffer.from(hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---- segredo do token (gerado uma vez, guardado no banco) ----
let SECRET = null;
async function getSecret() {
  if (SECRET) return SECRET;
  if (process.env.AUTH_SECRET) { SECRET = process.env.AUTH_SECRET; return SECRET; }
  const r = await query("select valor from app_config where chave = 'auth_secret'");
  if (r.rows[0]) { SECRET = r.rows[0].valor; return SECRET; }
  const v = crypto.randomBytes(32).toString('hex');
  await query('insert into app_config(chave, valor) values ($1,$2) on conflict (chave) do nothing', ['auth_secret', v]);
  const r2 = await query("select valor from app_config where chave = 'auth_secret'");
  SECRET = (r2.rows[0] && r2.rows[0].valor) || v;
  return SECRET;
}

// ---- token (payload.b64 . assinatura) ----
function b64(obj) { return Buffer.from(JSON.stringify(obj)).toString('base64url'); }
function sign(data, secret) { return crypto.createHmac('sha256', secret).update(data).digest('base64url'); }

async function emiteToken(usuario) {
  const secret = await getSecret();
  const payload = { id: usuario.id, nome: usuario.nome, nivel: usuario.nivel,
    cedente_id: usuario.cedente_id || null, exp: Date.now() + 12 * 3600 * 1000 };
  const data = b64(payload);
  return data + '.' + sign(data, secret);
}
async function leToken(token) {
  if (!token) return null;
  const [data, assin] = String(token).split('.');
  if (!data || !assin) return null;
  const secret = await getSecret();
  const esperado = sign(data, secret);
  const a = Buffer.from(assin), b = Buffer.from(esperado);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let p; try { p = JSON.parse(Buffer.from(data, 'base64url').toString()); } catch (e) { return null; }
  if (!p || !p.exp || p.exp < Date.now()) return null;
  return p;
}

// ---- middlewares ----
function tokenDaReq(req) {
  const h = req.headers.authorization || '';
  return h.startsWith('Bearer ') ? h.slice(7) : null;
}
// opcional: popula req.user se houver token válido, nunca bloqueia
async function comUsuario(req, res, next) {
  try { req.user = await leToken(tokenDaReq(req)); } catch (e) { req.user = null; }
  next();
}
// exige login
async function exigeLogin(req, res, next) {
  const u = await leToken(tokenDaReq(req));
  if (!u) return res.status(401).json({ error: 'Faça login para continuar' });
  req.user = u; next();
}
// exige diretoria
function exigeDiretoria(req, res, next) {
  if (!req.user || req.user.nivel !== 'diretoria') return res.status(403).json({ error: 'Acesso restrito à Diretoria' });
  next();
}

// ---- semente: garante os sócios como Diretoria (senha temporária, troca no 1º acesso) ----
const SEMENTE = [
  { login: 'Leonardo Lemos', nome: 'Leonardo Lemos' },
  { login: 'Ricardo Lemos', nome: 'Ricardo Lemos' },
];
const SENHA_TEMP = '10203040';
async function semeiaUsuarios() {
  try {
    for (const u of SEMENTE) {
      const existe = (await query('select id from usuario where lower(login)=lower($1)', [u.login])).rows[0];
      if (existe) continue;
      const { hash, salt } = hashSenha(SENHA_TEMP);
      await query(
        `insert into usuario (login, nome, nivel, senha_hash, senha_salt, trocar_senha, ativo)
         values ($1,$2,'diretoria',$3,$4,true,true)`, [u.login, u.nome, hash, salt]);
    }
  } catch (e) { console.error('semeiaUsuarios:', e.message); }
}

module.exports = { senhaValida, hashSenha, verificaSenha, emiteToken, leToken,
  comUsuario, exigeLogin, exigeDiretoria, semeiaUsuarios, SENHA_TEMP };
