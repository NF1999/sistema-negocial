'use strict';
// UTILITÁRIOS — configurações do sistema. Começa com Parâmetros da empresa (Negocial e NF).
const express = require('express');
const { query } = require('../db');
const { exigeLogin, exigeDiretoria } = require('../auth');
const router = express.Router();

const CAMPOS = ['razao_social', 'nome_fantasia', 'cnpj', 'endereco', 'bairro', 'cidade', 'uf', 'cep', 'telefone', 'email', 'pix_chave'];

// GET /empresas -> parâmetros das duas empresas (Negocial oficial e NF)
router.get('/empresas', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select id, oficial, ${CAMPOS.join(', ')} from empresa order by oficial desc, id`)).rows;
    res.json({ empresas: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PUT /empresas/:id -> atualiza os parâmetros de uma empresa (só Diretoria)
router.put('/empresas/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'id inválido' });
    const sets = [], vals = [];
    for (const c of CAMPOS) {
      if (req.body[c] !== undefined) {
        vals.push(c === 'uf' ? String(req.body[c] || '').toUpperCase().slice(0, 2) || null : (req.body[c] === '' ? null : req.body[c]));
        sets.push(`${c} = $${vals.length}`);
      }
    }
    if (!sets.length) return res.status(400).json({ error: 'Nada para salvar' });
    vals.push(id);
    const r = (await query(`update empresa set ${sets.join(', ')} where id = $${vals.length} returning id`, vals)).rows[0];
    if (!r) return res.status(404).json({ error: 'Empresa não encontrada' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Taxas e coeficientes: padrões por tipo de documento =====
// (a taxa por cedente fica no cadastro; aqui é o padrão de cada tipo)
router.get('/tipos', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select id, descricao, coalesce(taxa,0) as taxa, coalesce(emitir_boleto,false) as emitir_boleto, coalesce(qtd_dias,0) as qtd_dias
         from tipo_documento order by id`)).rows;
    res.json({ tipos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.put('/tipos/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sets = [], vals = [];
    if (req.body.descricao !== undefined) { vals.push(String(req.body.descricao).trim()); sets.push(`descricao=$${vals.length}`); }
    if (req.body.taxa !== undefined) { vals.push(Math.max(0, Number(req.body.taxa) || 0)); sets.push(`taxa=$${vals.length}`); }
    if (req.body.emitir_boleto !== undefined) { vals.push(!!req.body.emitir_boleto); sets.push(`emitir_boleto=$${vals.length}`); }
    if (req.body.qtd_dias !== undefined) { vals.push(Math.max(0, parseInt(req.body.qtd_dias, 10) || 0)); sets.push(`qtd_dias=$${vals.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nada para salvar' });
    vals.push(id);
    const r = (await query(`update tipo_documento set ${sets.join(', ')} where id=$${vals.length} returning id`, vals)).rows[0];
    if (!r) return res.status(404).json({ error: 'Tipo não encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Usuários e permissões (só Diretoria) =====
const auth = require('../auth');

async function contaDiretoriaAtiva(exclId) {
  const r = (await query(
    `select count(*)::int as n from usuario where nivel='diretoria' and ativo=true` + (exclId ? ` and id<>$1` : ''),
    exclId ? [exclId] : [])).rows[0];
  return r.n;
}

// GET /usuarios -> lista de usuários
router.get('/usuarios', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const rows = (await query(
      `select u.id, u.login, u.nome, u.nivel, u.ativo, u.trocar_senha, u.cedente_id,
              u.ultimo_acesso, p.nome as cedente_nome
         from usuario u left join pessoa p on p.id=u.cedente_id
        order by (u.nivel='diretoria') desc, u.ativo desc, u.nome`)).rows;
    res.json({ usuarios: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /usuarios -> cria usuário (senha temporária, troca no 1º acesso)
router.post('/usuarios', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const login = String(req.body.login || '').trim();
    const nome = String(req.body.nome || '').trim();
    const nivel = req.body.nivel === 'cedente' ? 'cedente' : 'diretoria';
    const cedente_id = nivel === 'cedente' && req.body.cedente_id ? Number(req.body.cedente_id) : null;
    if (!login || !nome) return res.status(400).json({ error: 'Informe login e nome' });
    const existe = (await query('select id from usuario where lower(login)=lower($1)', [login])).rows[0];
    if (existe) return res.status(409).json({ error: 'Já existe um usuário com esse login' });
    const { hash, salt } = auth.hashSenha(auth.SENHA_TEMP);
    const r = (await query(
      `insert into usuario (login, nome, nivel, senha_hash, senha_salt, trocar_senha, ativo, cedente_id)
       values ($1,$2,$3,$4,$5,true,true,$6) returning id`,
      [login, nome, nivel, hash, salt, cedente_id])).rows[0];
    res.json({ ok: true, id: r.id, senha_temporaria: auth.SENHA_TEMP });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PUT /usuarios/:id -> nome, nível e ativo
router.put('/usuarios/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const u = (await query('select id, nivel, ativo from usuario where id=$1', [id])).rows[0];
    if (!u) return res.status(404).json({ error: 'Usuário não encontrado' });
    const novoNivel = req.body.nivel === 'cedente' ? 'cedente' : (req.body.nivel === 'diretoria' ? 'diretoria' : u.nivel);
    const novoAtivo = req.body.ativo === undefined ? u.ativo : !!req.body.ativo;
    // não deixa o próprio usuário se rebaixar ou se desativar
    if (id === req.user.id && (novoNivel !== 'diretoria' || !novoAtivo)) {
      return res.status(400).json({ error: 'Você não pode rebaixar nem desativar o seu próprio usuário' });
    }
    // não deixa ficar sem nenhuma Diretoria ativa
    const perdeDir = u.nivel === 'diretoria' && u.ativo && (novoNivel !== 'diretoria' || !novoAtivo);
    if (perdeDir && (await contaDiretoriaAtiva(id)) === 0) {
      return res.status(400).json({ error: 'Precisa haver ao menos uma Diretoria ativa' });
    }
    const sets = [], vals = [];
    if (req.body.nome !== undefined) { vals.push(String(req.body.nome).trim()); sets.push(`nome=$${vals.length}`); }
    vals.push(novoNivel); sets.push(`nivel=$${vals.length}`);
    vals.push(novoAtivo); sets.push(`ativo=$${vals.length}`);
    if (req.body.cedente_id !== undefined) { vals.push(req.body.cedente_id ? Number(req.body.cedente_id) : null); sets.push(`cedente_id=$${vals.length}`); }
    vals.push(id);
    await query(`update usuario set ${sets.join(', ')} where id=$${vals.length}`, vals);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /usuarios/:id/reset-senha -> volta à senha temporária e exige troca
router.post('/usuarios/:id/reset-senha', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const u = (await query('select id from usuario where id=$1', [id])).rows[0];
    if (!u) return res.status(404).json({ error: 'Usuário não encontrado' });
    const { hash, salt } = auth.hashSenha(auth.SENHA_TEMP);
    await query('update usuario set senha_hash=$1, senha_salt=$2, trocar_senha=true where id=$3', [hash, salt, id]);
    res.json({ ok: true, senha_temporaria: auth.SENHA_TEMP });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
