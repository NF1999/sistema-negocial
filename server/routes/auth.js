'use strict';
const express = require('express');
const { query } = require('../db');
const a = require('../auth');
const router = express.Router();

// POST /api/auth/login  { login, senha }
router.post('/login', async (req, res) => {
  try {
    const login = String((req.body && req.body.login) || '').trim();
    const senha = String((req.body && req.body.senha) || '');
    if (!login || !senha) return res.status(400).json({ error: 'Informe usuário e senha' });
    // CNPJ/CPF digitado com pontuação também vale (login do cedente é só dígitos)
    const loginDig = login.replace(/\D/g, '');
    const chave = login.toLowerCase(), ip = a.ipDaReq(req);
    const min = a.bloqueado(chave, ip);
    if (min) return res.status(429).json({ error: `Muitas tentativas erradas. Tente de novo em ${min} min.` });
    const u = (await query(
      `select * from usuario where ativo and (lower(login)=lower($1) or (length($2)>=11 and login=$2))
        order by (lower(login)=lower($1)) desc limit 1`, [login, loginDig])).rows[0];
    if (!u || !a.verificaSenha(senha, u.senha_hash, u.senha_salt)) {
      a.registraFalha(chave, ip);
      return res.status(401).json({ error: 'Usuário ou senha inválidos' });
    }
    a.limpaFalhas(chave);
    await query('update usuario set ultimo_acesso=now() where id=$1', [u.id]);
    const token = await a.emiteToken(u);
    res.json({ token, usuario: { id: u.id, nome: u.nome, nivel: u.nivel,
      trocar_senha: u.trocar_senha, cedente_id: u.cedente_id, foto: u.foto || null } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/auth/me
router.get('/me', a.exigeLogin, async (req, res) => {
  const u = (await query('select id,nome,nivel,trocar_senha,cedente_id,foto from usuario where id=$1', [req.user.id])).rows[0];
  if (!u) return res.status(401).json({ error: 'Sessão inválida' });
  res.json({ usuario: u });
});

// GET /api/auth/assinatura -> assinatura de e-mail do usuário logado
router.get('/assinatura', a.exigeLogin, async (req, res) => {
  try {
    const u = (await query('select assinatura_html from usuario where id=$1', [req.user.id])).rows[0];
    res.json({ html: (u && u.assinatura_html) || '' });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
// PUT /api/auth/assinatura { html } -> grava (vazio = remove)
router.put('/assinatura', a.exigeLogin, async (req, res) => {
  try {
    let html = String((req.body && req.body.html) || '').trim();
    if (html.length > 3000000) return res.status(400).json({ error: 'Assinatura muito grande (máx. 3 MB)' });
    html = html.replace(/<script[\s\S]*?<\/script>/gi, '');
    await query('update usuario set assinatura_html=$2 where id=$1', [req.user.id, html || null]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PUT /api/auth/foto { foto } -> foto do usuário logado (data URL de imagem já recortada; vazio = remove)
router.put('/foto', a.exigeLogin, async (req, res) => {
  try {
    const foto = String((req.body && req.body.foto) || '').trim();
    if (foto && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(foto)) {
      return res.status(400).json({ error: 'Imagem inválida' });
    }
    if (foto.length > 1500000) return res.status(400).json({ error: 'Foto muito grande (máx. 1 MB)' });
    await query('update usuario set foto=$2 where id=$1', [req.user.id, foto || null]);
    res.json({ ok: true, foto: foto || null });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/auth/trocar-senha  { senha_atual, nova }
router.post('/trocar-senha', a.exigeLogin, async (req, res) => {
  try {
    const atual = String((req.body && req.body.senha_atual) || '');
    const nova = String((req.body && req.body.nova) || '');
    if (!a.senhaValida(nova)) return res.status(400).json({ error: 'A nova senha deve ter 8 dígitos numéricos' });
    if (a.senhaFraca(nova)) return res.status(400).json({ error: 'Senha muito fácil de adivinhar (sequência ou números repetidos). Escolha outra.' });
    const u = (await query('select * from usuario where id=$1', [req.user.id])).rows[0];
    if (!u) return res.status(401).json({ error: 'Sessão inválida' });
    if (!a.verificaSenha(atual, u.senha_hash, u.senha_salt)) {
      return res.status(403).json({ error: 'Senha atual incorreta' });
    }
    if (atual === nova) return res.status(400).json({ error: 'A nova senha deve ser diferente da atual' });
    const { hash, salt } = a.hashSenha(nova);
    await query('update usuario set senha_hash=$1, senha_salt=$2, trocar_senha=false where id=$3', [hash, salt, u.id]);
    a.esqueceSessao(u.id);
    // novo token já sem a marca de senha temporária (e com a senha nova: os tokens antigos caem)
    const token = await a.emiteToken({ ...u, senha_salt: salt, trocar_senha: false });
    res.json({ ok: true, token });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/auth/confirmar-senha  { senha }  -> valida a senha do usuário logado (p/ ações sensíveis)
router.post('/confirmar-senha', a.exigeLogin, async (req, res) => {
  try {
    const senha = String((req.body && req.body.senha) || '');
    const u = (await query('select senha_hash, senha_salt from usuario where id=$1', [req.user.id])).rows[0];
    const ok = u && a.verificaSenha(senha, u.senha_hash, u.senha_salt);
    // 403 (e não 401) para o app não derrubar a sessão por um erro de digitação
    if (!ok) return res.status(403).json({ error: 'Senha incorreta' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
