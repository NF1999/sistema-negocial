'use strict';
const express = require('express');
const { query, pool } = require('../db');
const { hashSenha, exigeLogin, exigeDiretoria } = require('../auth');
const router = express.Router();

const { senhaTemporaria: senhaTemp } = require('../auth');

const STATUS = { A: 'Acompanhado', B: 'Bloqueado', N: 'Normal' };

// Inativação automática CANCELADA (pedido do Leo, 02/12/2026): Ativo/Inativo é só manual
// (campo p.inativo). Cadastros marcados manualmente como Inativo continuam inativos.
// CTE mantido vazio para não quebrar as consultas que o referenciam.
const CTE = ``;
const ATIVO_CTE = `(not p.inativo)`;
const ATIVO_EXPR = `(not p.inativo)`;

// GET /api/cadastro/pessoas?q=&tipo=cedente|sacado&ativos=1&limit=&offset=
router.get('/pessoas', async (req, res) => {
  try {
    const tipo = req.query.tipo;
    const ativos = req.query.ativos !== '0'; // "Ativos" ligado por padrão
    const q = String(req.query.q || '').trim();
    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;
    const where = [];
    const p = [];
    if (tipo === 'cedente') where.push('p.eh_cedente');
    else if (tipo === 'sacado') where.push('p.eh_sacado');
    if (q) {
      const like = '%' + q + '%';
      const digits = q.replace(/\D/g, '');
      p.push(like); const i1 = p.length;
      let c = `p.nome ilike $${i1}`;
      if (digits) { p.push('%' + digits + '%'); c += ` or regexp_replace(coalesce(p.cpf_cnpj,''),'\\D','','g') like $${p.length}`; }
      where.push('(' + c + ')');
    }
    if (ativos) where.push(ATIVO_CTE);
    const wsql = where.length ? 'where ' + where.join(' and ') : '';
    const rows = (await query(
      `${CTE}
       select p.id, p.nome, p.nome_fantasia, p.cpf_cnpj, p.pessoa_fisica, p.eh_cedente, p.eh_sacado,
              p.status, r.descricao as restricao, p.inativo,
              p.taxa_fator, p.taxa_comissao, p.float_padrao, p.taxa_despesa,
              ${ATIVO_CTE} as ativo
         from pessoa p left join restricao r on r.id = p.restricao_id
         ${wsql}
         order by p.inativo asc, lower(p.nome)
         limit ${limit} offset ${offset}`, p)).rows;
    const total = (await query(
      `${CTE} select count(*)::int as n from pessoa p ${wsql}`, p)).rows[0].n;
    res.json({ total, limit, offset, pessoas: rows.map(r => ({ ...r, status_label: STATUS[r.status] || r.status || '—' })) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/cadastro/pessoas/por-doc/:doc -> verifica se já existe cadastro com esse CPF/CNPJ
// (checagem na hora, para avisar o usuário no Novo cadastro e evitar duplicata)
router.get('/pessoas/por-doc/:doc', async (req, res) => {
  try {
    const dig = String(req.params.doc || '').replace(/\D/g, '');
    if (dig.length < 11) return res.json({ existe: false });
    const r = (await query(
      `select id, nome, nome_fantasia, cpf_cnpj, eh_cedente, eh_sacado, coalesce(inativo,false) as inativo
         from pessoa
        where regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') = $1
        order by id limit 1`, [dig])).rows[0];
    res.json({ existe: !!r, pessoa: r || null });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/cadastro/pessoas/:id -> cadastro completo
router.get('/pessoas/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const p = (await query(
      `select p.*, p.dt_nascimento::text as dt_nascimento, r.descricao as restricao, ${ATIVO_EXPR} as ativo,
              rf.nome as resp_financeiro_link_nome, rf.cpf_cnpj as resp_financeiro_link_doc,
              fi.nome as fiador_link_nome, fi.cpf_cnpj as fiador_link_doc
         from pessoa p
         left join restricao r on r.id = p.restricao_id
         left join pessoa rf on rf.id = p.resp_financeiro_id
         left join pessoa fi on fi.id = p.fiador_id
        where p.id = $1`, [id])).rows[0];
    if (!p) return res.status(404).json({ error: 'Cadastro não encontrado' });
    p.status_label = STATUS[p.status] || p.status;
    // resumo de operação
    const op = (await query(
      `select (select count(*) from bordero b where b.cedente_id=$1) as borderos_cedente,
              (select count(*) from titulo t where t.sacado_id=$1) as titulos_sacado,
              (select max(b.dt_movimentacao) from bordero b where b.cedente_id=$1) as ultimo_desconto,
              (select coalesce(sum(t.valor_titulo),0) from bordero b join titulo t on t.bordero_id=b.id
                 where b.cedente_id=$1 and t.situacao in ('N','P')) as em_aberto_cedente,
              (select coalesce(sum(t.valor_titulo),0) from bordero b join titulo t on t.bordero_id=b.id join empresa e on e.id=b.empresa_id
                 where b.cedente_id=$1 and t.situacao in ('N','P') and e.oficial) as em_aberto_negocial,
              (select coalesce(sum(t.valor_titulo),0) from bordero b join titulo t on t.bordero_id=b.id join empresa e on e.id=b.empresa_id
                 where b.cedente_id=$1 and t.situacao in ('N','P') and not e.oficial) as em_aberto_nf`, [id])).rows[0];
    // acesso ao portal do cedente
    const u = (await query(
      `select login, ativo, trocar_senha, ultimo_acesso from usuario where cedente_id=$1 and nivel='cedente'`, [id])).rows[0];
    const portal = u ? { tem_acesso: true, login: u.login, ativo: u.ativo, trocar_senha: u.trocar_senha, ultimo_acesso: u.ultimo_acesso }
                     : { tem_acesso: false };
    const taxas_tipo = (await query(
      `select tipo_doc_id, taxa_fator, taxa_comissao, taxa_juros, taxa_prorroga, taxa_despesa, float_padrao
         from pessoa_taxa_tipo where pessoa_id=$1 order by tipo_doc_id`, [id])).rows;
    res.json({ pessoa: p, operacao: op, portal, taxas_tipo, restricoes: (await query(`select id,descricao from restricao order by descricao`)).rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/cadastro/pessoas/:id/portal-acesso -> libera/reseta o acesso do cedente ao portal
// (Diretoria). Gera senha temporária de 8 dígitos; o cedente troca no 1º acesso.
router.post('/pessoas/:id/portal-acesso', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const p = (await query('select id, nome, cpf_cnpj, eh_cedente from pessoa where id=$1', [id])).rows[0];
    if (!p) return res.status(404).json({ error: 'Cadastro não encontrado' });
    const login = String(p.cpf_cnpj || '').replace(/\D/g, '');
    if (login.length < 11) return res.status(400).json({ error: 'Cadastre o CNPJ do cedente antes de liberar o portal' });
    const temp = senhaTemp();
    const { hash, salt } = hashSenha(temp);
    const existe = (await query(`select id from usuario where cedente_id=$1 and nivel='cedente'`, [id])).rows[0];
    if (existe) {
      await query(`update usuario set login=$1, senha_hash=$2, senha_salt=$3, trocar_senha=true, ativo=true where id=$4`,
        [login, hash, salt, existe.id]);
    } else {
      // garante login único (um CNPJ pode já existir por engano)
      const dup = (await query('select id from usuario where lower(login)=lower($1)', [login])).rows[0];
      if (dup) return res.status(409).json({ error: 'Já existe um usuário com este CNPJ' });
      await query(
        `insert into usuario (login, nome, nivel, senha_hash, senha_salt, trocar_senha, ativo, cedente_id)
         values ($1,$2,'cedente',$3,$4,true,true,$5)`, [login, p.nome, hash, salt, id]);
    }
    res.json({ ok: true, login, senha_temporaria: temp, resetado: !!existe });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /api/cadastro/pessoas/:id/portal-acesso {ativo} -> ativa/suspende sem trocar senha
router.patch('/pessoas/:id/portal-acesso', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const ativo = req.body.ativo !== false;
    const r = (await query(`update usuario set ativo=$1 where cedente_id=$2 and nivel='cedente' returning id`, [ativo, id])).rows[0];
    if (!r) return res.status(404).json({ error: 'Esse cedente ainda não tem acesso ao portal' });
    res.json({ ok: true, ativo });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

const CAMPOS = ['nome', 'nome_fantasia', 'cpf_cnpj', 'pessoa_fisica', 'email', 'telefone', 'celular',
  'socio_responsavel', 'resp_financeiro_id', 'fiador_id',
  'resp_financeiro_nome', 'resp_financeiro_cpf', 'fiador_nome', 'fiador_cpf',
  'endereco', 'cep', 'cidade', 'uf', 'status', 'restricao_id', 'eh_cedente', 'eh_sacado', 'limite', 'limite_sacado',
  'taxa_fator', 'taxa_comissao', 'taxa_juros', 'taxa_prorroga', 'prazo_maximo', 'prazo_minimo',
  'float_padrao', 'taxa_despesa', 'inativo', 'obs', 'mostra_taxas_pdf', 'cessao_bcc_cedente',
  'banco_nome', 'agencia', 'conta', 'pix_chave',
  'doc_contrato_social', 'doc_contrato_fomento', 'doc_id_socios', 'doc_cartao_cnpj',
  'doc_comprov_endereco', 'doc_mov_financeira', 'doc_id_representante',
  'profissao', 'estado_civil', 'naturalidade', 'nacionalidade', 'rg', 'dt_nascimento',
  'capital_social', 'percentual_cotas'];

// GET /api/cadastro/cnpj/:cnpj -> consulta dados públicos na Receita (via BrasilAPI)
// Envia só o CNPJ (identificador público da empresa) ao serviço — nenhum dado do usuário.
router.get('/cnpj/:cnpj', exigeLogin, async (req, res) => {
  const digits = String(req.params.cnpj || '').replace(/\D/g, '');
  if (digits.length !== 14) return res.status(400).json({ error: 'CNPJ deve ter 14 dígitos' });
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + digits, {
      signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', 'Accept': 'application/json' }
    });
    if (r.status === 404) return res.status(404).json({ error: 'CNPJ não encontrado na Receita' });
    if (!r.ok) return res.status(502).json({ error: 'Receita indisponível (' + r.status + ')' });
    const d = await r.json();
    const end = [
      [d.descricao_tipo_de_logradouro, d.logradouro].filter(Boolean).join(' '),
      d.numero, d.complemento, d.bairro,
      [d.municipio, d.uf].filter(Boolean).join(' - '),
      d.cep ? ('CEP ' + String(d.cep).replace(/\D/g, '').replace(/^(\d{5})(\d{3})$/, '$1-$2')) : ''
    ].filter(function (x) { return x && String(x).trim(); }).join(', ');
    const tel = (d.ddd_telefone_1 || '').toString().trim();
    res.json({
      cnpj: digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'),
      nome: d.razao_social || '',
      nome_fantasia: d.nome_fantasia || '',
      email: (d.email || '').toLowerCase(),
      telefone: tel,
      endereco: end,
      cep: String(d.cep || '').replace(/\D/g, '').slice(0, 8),
      cidade: d.municipio || '',
      uf: d.uf || '',
      situacao: d.descricao_situacao_cadastral || d.situacao_cadastral || ''
    });
  } catch (err) {
    const msg = (err && err.name === 'AbortError') ? 'Tempo esgotado ao consultar a Receita' : String(err.message || err);
    res.status(502).json({ error: msg });
  } finally { clearTimeout(timer); }
});

// GET /api/cadastro/cep/:cep -> endereço pelo CEP (BrasilAPI, com ViaCEP de reserva).
// Envia só o CEP ao serviço público; nenhum dado do usuário.
async function cepFetchJson(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', 'Accept': 'application/json' } });
    if (r.status === 404 || r.status === 400) return { naoAchou: true };
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; } finally { clearTimeout(timer); }
}
router.get('/cep/:cep', exigeLogin, async (req, res) => {
  const cep = String(req.params.cep || '').replace(/\D/g, '');
  if (cep.length !== 8) return res.status(400).json({ error: 'CEP deve ter 8 dígitos' });
  let naoAchou = false;
  const b = await cepFetchJson('https://brasilapi.com.br/api/cep/v2/' + cep);
  if (b && !b.naoAchou && (b.city || b.street)) {
    return res.json({ cep, logradouro: b.street || '', bairro: b.neighborhood || '', cidade: b.city || '', uf: b.state || '' });
  }
  if (b && b.naoAchou) naoAchou = true;
  const v = await cepFetchJson('https://viacep.com.br/ws/' + cep + '/json/');
  if (v && !v.naoAchou && !v.erro && (v.localidade || v.logradouro)) {
    return res.json({ cep, logradouro: v.logradouro || '', bairro: v.bairro || '', cidade: v.localidade || '', uf: v.uf || '' });
  }
  if (naoAchou || (v && (v.erro || v.naoAchou))) return res.status(404).json({ error: 'CEP não encontrado' });
  res.status(502).json({ error: 'Serviço de CEP indisponível no momento' });
});

// ===== Consulta em lote da situação cadastral na Receita e inativação de sacados =====
// Regra (pedido do Leo): sacado PJ que não estiver ATIVA na Receita e sem valores pendentes
// (nenhum título em carteira/prorrogado e não é cedente) é inativado — reversível (nota em obs).
// Só o CNPJ é enviado ao serviço público (BrasilAPI); nenhum dado do usuário.
async function buscaSituacaoReceita(cnpj) {
  const digits = String(cnpj || '').replace(/\D/g, '');
  if (digits.length !== 14) return null;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const r = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + digits, {
      signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', 'Accept': 'application/json' }
    });
    if (r.status === 429) return { rateLimited: true };
    if (r.status === 404) return { situacao: 'NÃO ENCONTRADA' };
    if (!r.ok) return null;
    const d = await r.json();
    return { situacao: String(d.descricao_situacao_cadastral || d.situacao_cadastral || '').trim().toUpperCase() };
  } catch (e) { return null; } finally { clearTimeout(timer); }
}
// candidatos: sacado PJ (14 díg), não inativo, não cedente, ainda não checado, sem título em aberto
const SQL_RECEITA_BASE = `
  from pessoa s
  where s.eh_sacado and not coalesce(s.inativo,false) and not coalesce(s.eh_cedente,false)
    and length(regexp_replace(coalesce(s.cpf_cnpj,''),'[^0-9]','','g')) = 14
    and s.receita_checada_em is null
    and not exists (select 1 from titulo t where t.sacado_id = s.id and t.situacao in ('N','P'))`;

// GET /sacados/receita/pendentes -> quantos sacados ainda faltam checar
router.get('/sacados/receita/pendentes', exigeLogin, async (req, res) => {
  try {
    const n = (await query(`select count(*) n ${SQL_RECEITA_BASE}`)).rows[0].n;
    res.json({ restantes: Number(n) });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// POST /sacados/receita/processar {limite} -> checa um bloco e inativa os não-ativos
router.post('/sacados/receita/processar', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const limite = Math.min(Math.max(Number(req.body && req.body.limite) || 20, 1), 40);
    const alvos = (await query(`select s.id, s.cpf_cnpj ${SQL_RECEITA_BASE} order by s.id limit $1`, [limite])).rows;
    let inativados = 0, mantidos = 0, falhas = 0, rate = false;
    for (const s of alvos) {
      const r = await buscaSituacaoReceita(s.cpf_cnpj);
      if (r && r.rateLimited) { rate = true; break; }
      if (!r || !r.situacao) { falhas++; await new Promise(x => setTimeout(x, 250)); continue; }
      const inativar = r.situacao !== 'ATIVA';
      await query(
        `update pessoa set receita_situacao=$1::text, receita_checada_em=now(),
            inativo = case when $2::boolean then true else inativo end,
            obs = case when $2::boolean then concat(coalesce(obs,''),' [inativado ', to_char(now(),'DD/MM/YYYY'), ' — Receita: ', $1::text, ']') else obs end
          where id=$3::bigint`, [r.situacao, inativar, s.id]);
      if (inativar) inativados++; else mantidos++;
      await new Promise(x => setTimeout(x, 250)); // respeita o limite da BrasilAPI
    }
    const restantes = Number((await query(`select count(*) n ${SQL_RECEITA_BASE}`)).rows[0].n);
    res.json({ processados: alvos.length, inativados, mantidos, falhas, restantes, rate_limited: rate });
  } catch (e) { res.status(500).json({ error: String(e.message || e) }); }
});

// Colunas numéricas NOT NULL que não podem receber null (ex.: PF sem float preenchido).
const NUM_DEFAULT_ZERO = ['float_padrao'];
function normalizaNumericos(body) {
  for (const c of NUM_DEFAULT_ZERO) {
    // só mexe quando o campo foi enviado como vazio/null; se não veio (undefined), não altera
    if (c in body && (body[c] === null || body[c] === '')) body[c] = 0;
  }
  return body;
}
function montaUpdate(body) {
  const sets = [], vals = [];
  for (const c of CAMPOS) {
    if (body[c] !== undefined) { vals.push(body[c] === '' ? null : body[c]); sets.push(`${c}=$${vals.length}`); }
  }
  // cadastro único: cedente é sempre também sacado
  if (body.eh_cedente === true && body.eh_sacado === undefined) { vals.push(true); sets.push(`eh_sacado=$${vals.length}`); }
  return { sets, vals };
}

// Grava as taxas por tipo de documento (substitui as existentes). arr: [{tipo_doc_id, taxa_fator, ...}]
async function salvarTaxasTipo(pessoaId, arr) {
  if (arr === undefined) return; // campo ausente: não mexe
  await query(`delete from pessoa_taxa_tipo where pessoa_id=$1`, [pessoaId]);
  if (!Array.isArray(arr) || !arr.length) return;
  const num = v => (v === '' || v == null ? null : Number(v));
  for (const t of arr) {
    const tid = Number(t.tipo_doc_id);
    if (!tid) continue;
    await query(
      `insert into pessoa_taxa_tipo (pessoa_id, tipo_doc_id, taxa_fator, taxa_comissao, taxa_juros, taxa_prorroga, taxa_despesa, float_padrao)
       values ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [pessoaId, tid, num(t.taxa_fator), num(t.taxa_comissao), num(t.taxa_juros), num(t.taxa_prorroga), num(t.taxa_despesa), num(t.float_padrao)]);
  }
}

// PATCH /api/cadastro/pessoas/:id
router.patch('/pessoas/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const { sets, vals } = montaUpdate(normalizaNumericos(req.body || {}));
    if (!sets.length && req.body.taxas_tipo === undefined) return res.status(400).json({ error: 'Nada para alterar' });
    if (sets.length) {
      vals.push(id);
      const r = (await query(`update pessoa set ${sets.join(', ')} where id=$${vals.length} returning id`, vals)).rows[0];
      if (!r) return res.status(404).json({ error: 'Cadastro não encontrado' });
    }
    await salvarTaxasTipo(id, req.body.taxas_tipo);
    res.json({ ok: true, id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /api/cadastro/pessoas -> novo cadastro
router.post('/pessoas', async (req, res) => {
  try {
    const b = normalizaNumericos(req.body || {});
    if (!b.nome || !String(b.nome).trim()) return res.status(400).json({ error: 'Informe o nome' });
    // evita duplicata: não cria novo se já existe cadastro com o mesmo CPF/CNPJ
    const dig = String(b.cpf_cnpj || '').replace(/\D/g, '');
    if (dig.length >= 11) {
      const ja = (await query(
        `select id, nome from pessoa where regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') = $1 limit 1`, [dig])).rows[0];
      if (ja) return res.status(409).json({ error: 'Já existe um cadastro com este CPF/CNPJ: ' + (ja.nome || ''), pessoa_id: ja.id });
    }
    if (b.eh_cedente === true) b.eh_sacado = true; // cadastro único
    const { sets, vals } = montaUpdate(b);
    const cols = sets.map(s => s.split('=')[0]);
    // pessoa.id não tem sequence (ids preservam os códigos da Cuper): gera max+1
    const nid = Number((await query(`select coalesce(max(id),0)+1 as n from pessoa`)).rows[0].n);
    vals.push(nid);
    const ph = vals.map((_, i) => '$' + (i + 1));
    const r = (await query(
      `insert into pessoa (${cols.join(',')}, id, dt_cadastro) values (${ph.join(',')}, current_date) returning id`, vals)).rows[0];
    await salvarTaxasTipo(r.id, b.taxas_tipo);
    res.json({ ok: true, id: r.id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== Unificação de sacados duplicados (mesmo CNPJ/CPF) =====
// Canônico do grupo: preferir quem também é cedente, depois quem tem mais títulos, depois menor id.
// Move títulos (sacado e endossante) e fiador para o canônico; completa contatos vazios do canônico;
// os duplicados esvaziados saem da lista de sacados (eh_sacado=false, inativo=true) — reversível.
const SQL_GRUPOS_DUP = `
  with norm as (
    select id, nome, cpf_cnpj, eh_cedente, eh_sacado,
           regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') as doc
      from pessoa where eh_sacado = true
  ),
  grp as (
    select doc from norm where length(doc) >= 11 group by doc having count(*) > 1
  )
  select n.doc, n.id, n.nome, n.cpf_cnpj, n.eh_cedente,
         (select count(*) from titulo t where t.sacado_id = n.id) as qtd_titulos
    from norm n join grp g on g.doc = n.doc
   order by n.doc, n.eh_cedente desc, qtd_titulos desc, n.id`;

// GET: prévia — quantos grupos e quantos cadastros entram na unificação
router.get('/sacados/duplicados', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(SQL_GRUPOS_DUP, [])).rows;
    const grupos = {};
    for (const r of rows) { (grupos[r.doc] = grupos[r.doc] || []).push(r); }
    const docs = Object.keys(grupos);
    const amostra = docs.slice(0, 8).map(doc => {
      const g = grupos[doc]; const canon = g[0];
      return { doc, cpf_cnpj: canon.cpf_cnpj, manter: { id: canon.id, nome: canon.nome, qtd_titulos: Number(canon.qtd_titulos) },
        unificar: g.slice(1).map(x => ({ id: x.id, nome: x.nome, qtd_titulos: Number(x.qtd_titulos) })) };
    });
    res.json({ grupos: docs.length, cadastros_duplicados: rows.length - docs.length, cadastros_envolvidos: rows.length, amostra });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST: aplica a unificação. body opcional { limite } p/ processar em lotes (0/omitido = todos).
router.post('/sacados/unificar', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const rows = (await client.query(SQL_GRUPOS_DUP, [])).rows;
    const grupos = {};
    for (const r of rows) { (grupos[r.doc] = grupos[r.doc] || []).push(r); }
    let docs = Object.keys(grupos);
    const limite = Number(req.body && req.body.limite) || 0;
    if (limite > 0) docs = docs.slice(0, limite);
    await client.query('begin');
    let gruposFeitos = 0, cadastrosUnificados = 0, titulosMovidos = 0;
    for (const doc of docs) {
      const g = grupos[doc]; const canon = g[0]; const dups = g.slice(1); if (!dups.length) continue;
      const dupIds = dups.map(d => d.id);
      // move títulos (como sacado e como endossante) e fiador para o canônico
      const mv = await client.query(`update titulo set sacado_id=$1 where sacado_id = any($2::bigint[])`, [canon.id, dupIds]);
      titulosMovidos += mv.rowCount || 0;
      await client.query(`update titulo set endossante_id=$1 where endossante_id = any($2::bigint[])`, [canon.id, dupIds]);
      await client.query(`update fiador set fiador_id=$1 where fiador_id = any($2::bigint[])`, [canon.id, dupIds]);
      // completa no canônico os contatos que estiverem vazios, usando o 1º duplicado que tiver
      await client.query(`
        update pessoa p set
          email = coalesce(nullif(p.email,''), d.email),
          celular = coalesce(nullif(p.celular,''), d.celular),
          telefone = coalesce(nullif(p.telefone,''), d.telefone),
          endereco = coalesce(nullif(p.endereco,''), d.endereco),
          cep = coalesce(nullif(p.cep,''), d.cep),
          cidade = coalesce(nullif(p.cidade,''), d.cidade),
          uf = coalesce(nullif(p.uf,''), d.uf)
        from (
          select max(nullif(email,'')) email, max(nullif(celular,'')) celular, max(nullif(telefone,'')) telefone,
                 max(nullif(endereco,'')) endereco, max(nullif(cep,'')) cep, max(nullif(cidade,'')) cidade, max(nullif(uf,'')) uf
          from pessoa where id = any($2::bigint[])
        ) d
        where p.id = $1`, [canon.id, dupIds]);
      // duplicados saem da lista de sacados; se não forem cedentes, ficam inativos (reversível)
      await client.query(`update pessoa set eh_sacado=false,
          inativo = case when eh_cedente then inativo else true end,
          obs = concat(coalesce(obs,''), ' [unificado no sacado #', $1::text, ' em ', to_char(now(),'DD/MM/YYYY'), ']')
        where id = any($2::bigint[])`, [canon.id, dupIds]);
      gruposFeitos++; cadastrosUnificados += dupIds.length;
    }
    await client.query('commit');
    res.json({ ok: true, grupos_unificados: gruposFeitos, cadastros_unificados: cadastrosUnificados, titulos_movidos: titulosMovidos });
  } catch (err) { await client.query('rollback'); res.status(500).json({ error: String(err.message || err) }); }
  finally { client.release(); }
});

module.exports = router;
