'use strict';
// Autenticação sem dependências externas: senha via scrypt, token via HMAC-SHA256.
const crypto = require('crypto');
const { query } = require('./db');

// ---- senha (8 dígitos numéricos) ----
function senhaValida(s) { return /^[0-9]{8}$/.test(String(s || '')); }
// senha nova não pode ser óbvia: todos os dígitos iguais, sequência (12345678, 87654321),
// a senha temporária antiga do sistema ou repetições (12121212, 12341234). O login do cedente
// é o CNPJ (público), então uma senha óbvia seria a primeira a ser tentada.
function senhaFraca(s) {
  s = String(s || '');
  if (/^(\d)\1{7}$/.test(s)) return true;
  if ('0123456789012'.includes(s) || '9876543210987'.includes(s)) return true;
  if (s === '10203040' || /^(\d\d)\1{3}$/.test(s) || /^(\d{4})\1$/.test(s)) return true;
  return false;
}
// senha temporária aleatória de 8 dígitos (passada pela Diretoria ao usuário)
function senhaTemporaria() {
  let s = ''; for (let i = 0; i < 8; i++) s += crypto.randomInt(0, 10);
  return s;
}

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
// "versão da senha": muda sempre que a senha é trocada ou resetada (o salt é novo a cada troca).
// Vai dentro do token; se a senha mudar, os tokens antigos deixam de valer na hora.
function versaoSenha(u) { return String((u && u.senha_salt) || '').slice(0, 12); }
function b64(obj) { return Buffer.from(JSON.stringify(obj)).toString('base64url'); }
function sign(data, secret) { return crypto.createHmac('sha256', secret).update(data).digest('base64url'); }

async function emiteToken(usuario) {
  const secret = await getSecret();
  const payload = { id: usuario.id, nome: usuario.nome, nivel: usuario.nivel,
    cedente_id: usuario.cedente_id || null, ts: !!usuario.trocar_senha, sv: versaoSenha(usuario), exp: Date.now() + 12 * 3600 * 1000 };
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

// ---- "state" do OAuth do Google: só quem está logado como Diretoria inicia a conexão ----
async function estadoOAuth() {
  const data = 'g' + (Date.now() + 15 * 60 * 1000);
  return data + '.' + sign(data, await getSecret());
}
async function confereEstadoOAuth(st) {
  const [data, assin] = String(st || '').split('.');
  if (!data || !assin) return false;
  const esperado = sign(data, await getSecret());
  if (assin.length !== esperado.length || !crypto.timingSafeEqual(Buffer.from(assin), Buffer.from(esperado))) return false;
  return Number(data.slice(1)) > Date.now();
}
// o link do navegador não leva cabeçalho: o token vem em ?t=
async function diretoriaPelaQuery(req) {
  const u = await leToken(String(req.query.t || '')).catch(() => null);
  return !!(u && u.nivel === 'diretoria' && !u.ts && (await sessaoValida(u).catch(() => false)));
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
  const u = await leToken(tokenDaReq(req)).catch(() => null);
  if (!u || !(await sessaoValida(u).catch(() => false))) return res.status(401).json({ error: 'Faça login para continuar' });
  req.user = u; next();
}
// exige diretoria
function exigeDiretoria(req, res, next) {
  if (!req.user || req.user.nivel !== 'diretoria') return res.status(403).json({ error: 'Acesso restrito à Diretoria' });
  next();
}

// ---- a sessão ainda vale? ----
// O token sozinho valeria por 12 h mesmo depois de o acesso ser suspenso ou a senha resetada.
// Aqui confere no banco (com um cache curto de 20 s): usuário ativo, mesmo nível/cedente e
// a mesma senha de quando o token foi emitido.
const _sessao = new Map();
async function sessaoValida(p) {
  const agora = Date.now(), c = _sessao.get(p.id);
  let u = c && agora - c.t < 20000 ? c.u : null;
  if (!u) {
    u = (await query('select ativo, nivel, cedente_id, senha_salt from usuario where id=$1', [p.id])).rows[0] || { ativo: false };
    _sessao.set(p.id, { u, t: agora });
  }
  return !!(u.ativo && u.nivel === p.nivel && String(u.cedente_id || '') === String(p.cedente_id || '')
    && p.sv && p.sv === versaoSenha(u));
}
// chamar depois de mudar senha/ativo/nível de um usuário (vale na hora, sem esperar o cache)
function esqueceSessao(id) { if (id == null) _sessao.clear(); else _sessao.delete(Number(id)); }

// ---- portão geral da API ----
// Tudo em /api exige login. O cedente só alcança o portal e o próprio login;
// quem ainda está com a senha temporária só alcança /api/auth (para trocá-la).
// Abertos: saúde, login e os retornos do Google (navegação do navegador).
const ABERTOS = [
  /^\/health$/,
  /^\/auth\/login$/,
  /^\/google\/(connect|callback)$/,
  /^\/agenda\/drive-oauth\/(start|callback)$/,
  /^\/whatsapp\/webhook$/, // chamado pela Meta: vale a assinatura, conferida na rota
];
async function portaoApi(req, res, next) {
  const rota = req.path; // relativo a /api
  if (ABERTOS.some((r) => r.test(rota))) return next();
  const u = await leToken(tokenDaReq(req)).catch(() => null);
  if (!u || !(await sessaoValida(u).catch(() => false))) return res.status(401).json({ error: 'Faça login para continuar' });
  req.user = u;
  if (rota.startsWith('/auth/')) return next();
  if (u.ts) return res.status(403).json({ error: 'Troque a senha temporária para continuar', trocar_senha: true });
  if (rota.startsWith('/portal/')) return next(); // o portal confere o nível cedente
  if (u.nivel !== 'diretoria') return res.status(403).json({ error: 'Acesso restrito à Diretoria' });
  next();
}

// ---- trava contra tentativas de senha (memória do servidor) ----
// 5 erros seguidos no mesmo usuário travam esse usuário por 15 minutos;
// 30 erros do mesmo endereço em 15 minutos travam o endereço.
const JANELA = 15 * 60 * 1000;
const _falhas = new Map();
function _reg(chave) {
  const agora = Date.now(); let r = _falhas.get(chave);
  if (!r || agora - r.ini > JANELA) { r = { n: 0, ini: agora }; _falhas.set(chave, r); }
  return r;
}
// O primeiro item do X-Forwarded-For é escrito pelo próprio visitante (dá para falsificar e
// fugir da trava por endereço). Usa o IP que o Cloudflare/Render informam, ou o último da lista.
function ipDaReq(req) {
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf;
  const xf = String(req.headers['x-forwarded-for'] || '').split(',').map((x) => x.trim()).filter(Boolean);
  return xf[xf.length - 1] || req.socket.remoteAddress || '?';
}
function bloqueado(login, ip) {
  const agora = Date.now();
  const a = _falhas.get('u:' + login), b = _falhas.get('ip:' + ip);
  if (a && a.n >= 5 && agora - a.ini <= JANELA) return Math.ceil((JANELA - (agora - a.ini)) / 60000);
  if (b && b.n >= 30 && agora - b.ini <= JANELA) return Math.ceil((JANELA - (agora - b.ini)) / 60000);
  return 0;
}
function registraFalha(login, ip) { _reg('u:' + login).n++; _reg('ip:' + ip).n++; }
function limpaFalhas(login) { _falhas.delete('u:' + login); }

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
  await recuperaAcesso();
}

// ---- acesso de emergência ----
// Se ninguém da Diretoria conseguir entrar: no Render, em Environment, criar
// RECUPERAR_ACESSO = "Leonardo Lemos:12345678" (login:senha de 8 dígitos).
// No próximo deploy essa pessoa volta a entrar com essa senha (e troca no 1º acesso).
// Depois de entrar, apague a variável no Render.
async function recuperaAcesso() {
  const v = String(process.env.RECUPERAR_ACESSO || '').trim();
  if (!v) return;
  const i = v.lastIndexOf(':');
  const login = v.slice(0, i).trim(), senha = v.slice(i + 1).trim();
  if (i < 1 || !senhaValida(senha)) { console.error('RECUPERAR_ACESSO inválido (use login:8 dígitos)'); return; }
  try {
    const { hash, salt } = hashSenha(senha);
    const r = await query(
      `update usuario set senha_hash=$1, senha_salt=$2, trocar_senha=true, ativo=true
        where lower(login)=lower($3) and nivel='diretoria' returning id`, [hash, salt, login]);
    console.log(r.rowCount ? 'RECUPERAR_ACESSO aplicado para ' + login + ' (apague a variável no Render)'
                           : 'RECUPERAR_ACESSO: usuário da Diretoria não encontrado: ' + login);
  } catch (e) { console.error('recuperaAcesso:', e.message); }
}

module.exports = { senhaFraca, esqueceSessao, versaoSenha, estadoOAuth, confereEstadoOAuth, diretoriaPelaQuery, senhaValida, senhaTemporaria, portaoApi, bloqueado, registraFalha, limpaFalhas, ipDaReq, hashSenha, verificaSenha, emiteToken, leToken,
  comUsuario, exigeLogin, exigeDiretoria, semeiaUsuarios, SENHA_TEMP };
