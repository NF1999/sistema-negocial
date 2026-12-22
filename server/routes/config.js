'use strict';
// UTILITÁRIOS — configurações do sistema. Começa com Parâmetros da empresa (Negocial e NF).
const express = require('express');
const { query } = require('../db');
const { condBusca } = require('../busca');
const { exigeLogin, exigeDiretoria } = require('../auth');
const router = express.Router();

const CAMPOS = ['razao_social', 'nome_fantasia', 'cnpj', 'endereco', 'bairro', 'cidade', 'uf', 'cep', 'telefone', 'email', 'pix_chave'];

// Colaboradores do rail (nome, função, foto). Vazio = padrão do sistema.
const COLABS = ['geraldo', 'betina', 'ubaldo'];
router.get('/colaboradores', exigeLogin, async (req, res) => {
  try {
    const r = await query('select id, nome, funcao, foto from colaborador');
    res.json({ colaboradores: r.rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
router.put('/colaboradores/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = String(req.params.id || '');
    if (!COLABS.includes(id)) return res.status(404).json({ error: 'Colaborador não encontrado' });
    const b = req.body || {};
    const nome = String(b.nome || '').trim().slice(0, 60) || null;
    const funcao = String(b.funcao || '').trim().slice(0, 60) || null;
    let foto;
    if (Object.prototype.hasOwnProperty.call(b, 'foto')) {
      foto = String(b.foto || '').trim();
      if (foto && !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(foto)) return res.status(400).json({ error: 'Imagem inválida' });
      if (foto.length > 1500000) return res.status(400).json({ error: 'Foto muito grande (máx. 1 MB)' });
    }
    const r = await query(
      `insert into colaborador (id, nome, funcao, foto, atualizado_em) values ($1,$2,$3,$4,now())
       on conflict (id) do update set nome=excluded.nome, funcao=excluded.funcao,
         foto=case when $5 then excluded.foto else colaborador.foto end, atualizado_em=now()
       returning id, nome, funcao, foto`,
      [id, nome, funcao, foto === undefined ? null : (foto || null), foto !== undefined]);
    res.json({ ok: true, colaborador: r.rows[0] });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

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
    const temp = auth.senhaTemporaria();
    const { hash, salt } = auth.hashSenha(temp);
    const r = (await query(
      `insert into usuario (login, nome, nivel, senha_hash, senha_salt, trocar_senha, ativo, cedente_id)
       values ($1,$2,$3,$4,$5,true,true,$6) returning id`,
      [login, nome, nivel, hash, salt, cedente_id])).rows[0];
    res.json({ ok: true, id: r.id, senha_temporaria: temp });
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
    auth.esqueceSessao(id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /usuarios/:id/reset-senha -> volta à senha temporária e exige troca
router.post('/usuarios/:id/reset-senha', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const u = (await query('select id from usuario where id=$1', [id])).rows[0];
    if (!u) return res.status(404).json({ error: 'Usuário não encontrado' });
    const temp = auth.senhaTemporaria();
    const { hash, salt } = auth.hashSenha(temp);
    await query('update usuario set senha_hash=$1, senha_salt=$2, trocar_senha=true where id=$3', [hash, salt, id]);
    auth.esqueceSessao(id);
    res.json({ ok: true, senha_temporaria: temp });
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
      const defs = (await query(
        `select column_name, data_type from information_schema.columns
           where table_schema='public' and table_name=$1 order by ordinal_position`, [t])).rows;
      const cols = defs.map(c => c.column_name);
      if (!cols.length) continue;
      const colList = cols.map(c => `"${c}"`).join(', ');
      await put(`\n-- ${t}\n`);
      const LOTE = defs.some(c => c.data_type === 'bytea') ? 10 : 2000; // tabela com arquivos: poucas linhas por vez, para não estourar a memória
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

// ===== Avalistas e sócios: lista de cadastro (vínculos fiador/sócio -> cedente) =====
router.get('/avalistas', exigeLogin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    const args = [];
    let filtro = '';
    if (q) filtro = ' and ' + condBusca(q, args, { nomes: ['p.nome', 'c.nome'], docs: ['p.cpf_cnpj'] });
    const rows = (await query(
      `select coalesce(nullif(f.tipo_fiador,''), nullif(f.tipo_responsavel,'')) as tipo,
              f.qtd_cota, f.valor_cota,
              p.nome as nome, p.cpf_cnpj as cpf, coalesce(nullif(p.telefone,''), p.celular) as tel,
              p.pessoa_fisica, c.nome as cedente
         from fiador f
         join pessoa p on p.id = f.fiador_id
         left join pessoa c on c.id = f.cedente_id
        where true ${filtro}
        order by p.nome, c.nome`, args)).rows;
    res.json({ avalistas: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Integração contábil: exportação de lançamentos em .xlsx para conciliação =====
const ExcelJS = require('exceljs');
function periodo(req) {
  const hoje = new Date();
  const prim = new Date(hoje.getFullYear(), hoje.getMonth(), 1).toISOString().slice(0, 10);
  const ult = new Date(hoje.getFullYear(), hoje.getMonth() + 1, 0).toISOString().slice(0, 10);
  const de = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : prim;
  const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : ult;
  let empFiltro = '', emp = String(req.query.empresa || '').toLowerCase();
  if (emp === 'negocial') empFiltro = ' and e.oficial = true';
  else if (emp === 'nf') empFiltro = ' and e.oficial = false';
  return { de, ate, empFiltro, emp };
}
router.get('/contabil', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const { de, ate, empFiltro, emp } = periodo(req);
    const ops = (await query(
      `select b.dt_movimentacao as data, b.numero, e.nome_fantasia as empresa, ced.nome as cedente, ced.cpf_cnpj as cpf,
              b.valor_titulos, b.valor_liquido, b.valor_comissao, b.valor_f_compra, b.valor_iof,
              b.perc_iof_adicional, b.valor_iss, b.valor_pis, b.valor_cofins, b.valor_csll, b.valor_irenda,
              b.valor_despesa, b.valor_recompra, b.valor_pendencias
         from bordero b join empresa e on e.id = b.empresa_id
         left join pessoa ced on ced.id = b.cedente_id
        where b.simulacao is not true and b.dt_movimentacao::date between $1 and $2 ${empFiltro}
        order by b.dt_movimentacao, b.numero`, [de, ate])).rows;
    const liq = (await query(
      `select bt.dt_baixa as data, b.numero as bordero, e.nome_fantasia as empresa,
              ced.nome as cedente, sac.nome as sacado, t.numero_doc as titulo,
              bt.valor, bt.principal, bt.juros, bt.multa, coalesce(bt.tarifa,0) as tarifa, bt.origem, bt.pagante
         from baixa_titulo bt
         join titulo t on t.id = bt.titulo_id
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa ced on ced.id = b.cedente_id
         left join pessoa sac on sac.id = t.sacado_id
        where bt.estornado = false and bt.dt_baixa::date between $1 and $2 ${empFiltro}
        order by bt.dt_baixa, b.numero`, [de, ate])).rows;
    const pag = (await query(
      `select b.dt_pagamento as data, b.numero as bordero, e.nome_fantasia as empresa,
              ced.nome as cedente, b.valor_pago, b.forma_pagamento
         from bordero b join empresa e on e.id = b.empresa_id
         left join pessoa ced on ced.id = b.cedente_id
        where b.pago = true and b.dt_pagamento is not null and b.dt_pagamento::date between $1 and $2 ${empFiltro}
        order by b.dt_pagamento, b.numero`, [de, ate])).rows;

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Sistema Negocial';
    const MOEDA = '#,##0.00';
    const estiloCab = (ws) => { ws.getRow(1).font = { bold: true }; ws.getRow(1).alignment = { vertical: 'middle' }; };
    const addSheet = (nome, colunas, dados) => {
      const ws = wb.addWorksheet(nome);
      ws.columns = colunas.map(c => ({ header: c.h, key: c.k, width: c.w || 16, style: c.money ? { numFmt: MOEDA } : {} }));
      dados.forEach(d => ws.addRow(d));
      estiloCab(ws);
      ws.views = [{ state: 'frozen', ySplit: 1 }];
    };
    const d10 = (v) => v ? new Date(v).toISOString().slice(0, 10) : '';

    addSheet('Operações', [
      { h: 'Data', k: 'data', w: 12 }, { h: 'Nº borderô', k: 'numero', w: 12 }, { h: 'Empresa', k: 'empresa', w: 12 },
      { h: 'Cedente', k: 'cedente', w: 30 }, { h: 'CPF/CNPJ', k: 'cpf', w: 18 },
      { h: 'Valor títulos', k: 'vt', w: 15, money: 1 }, { h: 'Valor líquido', k: 'vl', w: 15, money: 1 },
      { h: 'Comissão', k: 'com', w: 13, money: 1 }, { h: 'F. compra', k: 'des', w: 13, money: 1 },
      { h: 'IOF', k: 'iof', w: 12, money: 1 }, { h: '% IOF adic.', k: 'iofa', w: 12 },
      { h: 'ISS', k: 'iss', w: 11, money: 1 }, { h: 'PIS', k: 'pis', w: 11, money: 1 }, { h: 'COFINS', k: 'cof', w: 11, money: 1 },
      { h: 'CSLL', k: 'csll', w: 11, money: 1 }, { h: 'IR', k: 'ir', w: 11, money: 1 },
      { h: 'Despesas', k: 'desp', w: 12, money: 1 }, { h: 'Recompra', k: 'rec', w: 13, money: 1 }, { h: 'Pendências', k: 'pend', w: 13, money: 1 },
    ], ops.map(o => ({
      data: d10(o.data), numero: o.numero, empresa: o.empresa, cedente: o.cedente, cpf: o.cpf,
      vt: +o.valor_titulos || 0, vl: +o.valor_liquido || 0, com: +o.valor_comissao || 0,
      des: +o.valor_f_compra || 0, iof: +o.valor_iof || 0, iofa: +o.perc_iof_adicional || 0, iss: +o.valor_iss || 0, pis: +o.valor_pis || 0,
      cof: +o.valor_cofins || 0, csll: +o.valor_csll || 0, ir: +o.valor_irenda || 0,
      desp: +o.valor_despesa || 0, rec: +o.valor_recompra || 0, pend: +o.valor_pendencias || 0,
    })));

    addSheet('Liquidações', [
      { h: 'Data', k: 'data', w: 12 }, { h: 'Nº borderô', k: 'bordero', w: 12 }, { h: 'Empresa', k: 'empresa', w: 12 },
      { h: 'Cedente', k: 'cedente', w: 28 }, { h: 'Sacado', k: 'sacado', w: 28 }, { h: 'Título', k: 'titulo', w: 14 },
      { h: 'Valor baixa', k: 'valor', w: 14, money: 1 }, { h: 'Principal', k: 'prin', w: 13, money: 1 },
      { h: 'Juros', k: 'juros', w: 12, money: 1 }, { h: 'Multa', k: 'multa', w: 12, money: 1 }, { h: 'Tarifa', k: 'tarifa', w: 12, money: 1 },
      { h: 'Origem', k: 'origem', w: 14 }, { h: 'Pagante', k: 'pagante', w: 18 },
    ], liq.map(l => ({
      data: d10(l.data), bordero: l.bordero, empresa: l.empresa, cedente: l.cedente, sacado: l.sacado, titulo: l.titulo,
      valor: +l.valor || 0, prin: +l.principal || 0, juros: +l.juros || 0, multa: +l.multa || 0, tarifa: +l.tarifa || 0, origem: l.origem, pagante: l.pagante,
    })));

    addSheet('Pagamentos ao cedente', [
      { h: 'Data', k: 'data', w: 12 }, { h: 'Nº borderô', k: 'bordero', w: 12 }, { h: 'Empresa', k: 'empresa', w: 12 },
      { h: 'Cedente', k: 'cedente', w: 30 }, { h: 'Valor pago', k: 'valor', w: 15, money: 1 }, { h: 'Forma', k: 'forma', w: 16 },
    ], pag.map(p => ({
      data: d10(p.data), bordero: p.bordero, empresa: p.empresa, cedente: p.cedente, valor: +p.valor_pago || 0, forma: p.forma_pagamento,
    })));

    const sufixo = emp === 'negocial' ? '-negocial' : emp === 'nf' ? '-nf' : '';
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="contabil${sufixo}-${de}_a_${ate}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: String(err.message || err) });
    else res.end();
  }
});

module.exports = router;
