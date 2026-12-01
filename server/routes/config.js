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

// ===== Limites e restrições: tipos de restrição (os limites por cliente ficam no cadastro) =====
router.get('/restricoes', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select r.id, r.descricao, (select count(*)::int from pessoa p where p.restricao_id=r.id) as em_uso
         from restricao r order by r.descricao`)).rows;
    res.json({ restricoes: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.post('/restricoes', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const d = String(req.body.descricao || '').trim();
    if (!d) return res.status(400).json({ error: 'Informe a descrição' });
    const ex = (await query('select id from restricao where lower(descricao)=lower($1)', [d])).rows[0];
    if (ex) return res.status(409).json({ error: 'Já existe uma restrição com esse nome' });
    const r = (await query('insert into restricao (id, descricao) values ((select coalesce(max(id),0)+1 from restricao), $1) returning id', [d])).rows[0];
    res.json({ ok: true, id: r.id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.put('/restricoes/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const d = String(req.body.descricao || '').trim();
    if (!d) return res.status(400).json({ error: 'Informe a descrição' });
    const r = (await query('update restricao set descricao=$1 where id=$2 returning id', [d, Number(req.params.id)])).rows[0];
    if (!r) return res.status(404).json({ error: 'Restrição não encontrada' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.delete('/restricoes/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const uso = (await query('select count(*)::int as n from pessoa where restricao_id=$1', [id])).rows[0].n;
    if (uso > 0) return res.status(409).json({ error: 'Restrição em uso por ' + uso + ' cliente(s); não dá para excluir' });
    await query('delete from restricao where id=$1', [id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Bancos e portadores =====
router.get('/bancos', exigeLogin, async (req, res) => {
  try {
    const bancos = (await query(`select id, nome, cnab, conta_contabil from banco order by id`)).rows;
    const portadores = (await query(`select id, descricao, tipo from portador order by id`)).rows;
    res.json({ bancos, portadores });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.post('/bancos', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = String(req.body.id || '').trim();
    const nome = String(req.body.nome || '').trim();
    if (!id || !nome) return res.status(400).json({ error: 'Informe o código e o nome do banco' });
    const ex = (await query('select id from banco where id=$1', [id])).rows[0];
    if (ex) return res.status(409).json({ error: 'Já existe banco com esse código' });
    await query(`insert into banco (id, nome, cnab, conta_contabil) values ($1,$2,$3,$4)`,
      [id, nome, req.body.cnab || null, req.body.conta_contabil || null]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.put('/bancos/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const r = (await query(`update banco set nome=coalesce($2,nome), cnab=$3, conta_contabil=$4 where id=$1 returning id`,
      [String(req.params.id), req.body.nome != null ? String(req.body.nome).trim() : null, req.body.cnab || null, req.body.conta_contabil || null])).rows[0];
    if (!r) return res.status(404).json({ error: 'Banco não encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.post('/portadores', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = String(req.body.id || '').trim();
    const descricao = String(req.body.descricao || '').trim();
    if (!id || !descricao) return res.status(400).json({ error: 'Informe o código e a descrição' });
    const ex = (await query('select id from portador where id=$1', [id])).rows[0];
    if (ex) return res.status(409).json({ error: 'Já existe portador com esse código' });
    await query(`insert into portador (id, descricao, tipo) values ($1,$2,$3)`, [id, descricao, req.body.tipo || null]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.put('/portadores/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const r = (await query(`update portador set descricao=coalesce($2,descricao), tipo=$3 where id=$1 returning id`,
      [String(req.params.id), req.body.descricao != null ? String(req.body.descricao).trim() : null, req.body.tipo || null])).rows[0];
    if (!r) return res.status(404).json({ error: 'Portador não encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Feriados (calendário para cálculo de prazos) =====
router.get('/feriados', exigeLogin, async (req, res) => {
  try {
    const ano = Number(req.query.ano) || null;
    const rows = (await query(
      `select to_char(data,'YYYY-MM-DD') as data, descricao from feriado` +
      (ano ? ` where extract(year from data)=$1` : '') + ` order by data`, ano ? [ano] : [])).rows;
    res.json({ feriados: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.post('/feriados', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const data = String(req.body.data || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return res.status(400).json({ error: 'Data inválida (AAAA-MM-DD)' });
    await query(`insert into feriado (data, descricao) values ($1::date,$2)
                 on conflict (data) do update set descricao=excluded.descricao`, [data, String(req.body.descricao || '').trim() || null]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.delete('/feriados/:data', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    await query(`delete from feriado where data=$1::date`, [String(req.params.data)]);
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

// ===== Backup: cópia completa dos dados em .sql (plano grátis do Render não faz backup) =====
function sqlLiteral(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return "'" + v.toISOString() + "'";
  if (Buffer.isBuffer(v)) return "'\\x" + v.toString('hex') + "'";
  if (typeof v === 'object') return "'" + JSON.stringify(v).replace(/'/g, "''") + "'::jsonb";
  return "'" + String(v).replace(/'/g, "''") + "'";
}
async function tabelasPublicas() {
  return (await query(
    `select table_name from information_schema.tables
       where table_schema='public' and table_type='BASE TABLE'
       and table_name <> '_migrations'
       order by table_name`)).rows.map(r => r.table_name);
}
// GET /backup/info -> tabelas e contagem de linhas, para a tela
router.get('/backup/info', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const tabs = await tabelasPublicas();
    const info = [];
    for (const t of tabs) {
      const n = (await query(`select count(*)::bigint as n from "${t}"`)).rows[0].n;
      info.push({ tabela: t, linhas: Number(n) });
    }
    res.json({ tabelas: info, total: info.reduce((s, x) => s + x.linhas, 0) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
// GET /backup -> stream de um .sql restaurável (somente dados; o schema vem das migrações)
const zlib = require('zlib');
router.get('/backup', exigeLogin, exigeDiretoria, async (req, res) => {
  const gz = zlib.createGzip({ level: 6 });
  const put = (s) => new Promise((resolve, reject) => {
    gz.write(s, (e) => e ? reject(e) : null);
    if (gz.writableNeedDrain) gz.once('drain', resolve); else resolve();
  });
  try {
    const tabs = await tabelasPublicas();
    const dia = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/gzip');
    res.setHeader('Content-Disposition', `attachment; filename="negocial-backup-${dia}.sql.gz"`);
    gz.pipe(res);
    await put(`-- Backup Sistema Negocial em ${new Date().toISOString()}\n`);
    await put(`-- Somente dados. Restaure em um banco com o schema das migrações aplicadas.\n`);
    await put(`-- Descompacte e restaure:  gunzip -c negocial-backup-${dia}.sql.gz | psql SUA_URL\n`);
    await put(`-- Para substituir tudo, rode antes: TRUNCATE <tabela> CASCADE; (cuidado!)\n`);
    await put(`SET session_replication_role = 'replica';\nBEGIN;\n`);
    for (const t of tabs) {
      const cols = (await query(
        `select column_name from information_schema.columns
           where table_schema='public' and table_name=$1 order by ordinal_position`, [t])).rows.map(c => c.column_name);
      if (!cols.length) continue;
      const colList = cols.map(c => `"${c}"`).join(', ');
      await put(`\n-- ${t}\n`);
      const LOTE = 2000;
      let off = 0, lidos;
      do {
        const rows = (await query(`select ${colList} from "${t}" order by ctid offset ${off} limit ${LOTE}`)).rows;
        lidos = rows.length;
        let buf = '';
        for (const r of rows) {
          const vals = cols.map(c => sqlLiteral(r[c])).join(', ');
          buf += `INSERT INTO "${t}" (${colList}) VALUES (${vals});\n`;
        }
        if (buf) await put(buf);
        off += LOTE;
      } while (lidos === LOTE);
    }
    await put(`\nCOMMIT;\nSET session_replication_role = 'origin';\n`);
    gz.end();
  } catch (err) {
    if (!res.headersSent) { res.status(500).json({ error: String(err.message || err) }); }
    else { try { await put(`\n-- ERRO durante o backup: ${String(err.message || err)}\n`); } catch (_) {} gz.end(); }
  }
});

module.exports = router;
