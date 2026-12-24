'use strict';
const express = require('express');
const { consultaCnpj } = require('../receita');
const { query, pool } = require('../db');
const { calcTitulo, vencEfetivo: vencEfetivoBase, diasEntre, carregaFeriados, diaUtil, ultimoUtilAntes } = require('../calc');
const { exigeLogin, exigeDiretoria, verificaSenha } = require('../auth');
const { parseDuplicataText } = require('../duplicata');
const { criarInstrucao } = require('../instrucoes');
const { condBusca, ordemInicio } = require('../busca');
const arqBord = require('../bordero_arquivos');
const mail = require('./mail');
const googleRt = require('./google');
const { htmlsParaPdf } = require('../pdf_html');
const router = express.Router();

// feriados (tabela feriado) em cache de 1 min, usados no vencimento efetivo de todo cálculo de dias
let FER = new Set(), FER_EM = 0;
router.use(async (req, res, next) => {
  if (Date.now() - FER_EM > 60000) { FER = await carregaFeriados(query); FER_EM = Date.now(); }
  next();
});
function vencEfetivo(venc, floatD) { return vencEfetivoBase(venc, floatD, FER); }
// ---- trava de título duplicado: mesmo nº + mesmo sacado + mesmo cedente ----
// nº comparado normalizado (maiúsculo, só letras/dígitos, sem zeros à esquerda): "003540", "3540 " e "3.540" são o mesmo;
// "3540-A" (parcela) é outro. Sacado/cedente iguais pelo id OU pelo mesmo CPF/CNPJ (cadastro repetido).
// Não conta título cancelado, borderô cancelado nem simulação salva.
function numDocNorm(v) {
  return String(v == null ? '' : v).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/[^0-9A-Z]/g, '').replace(/^0+(?=.)/, '');
}
const NUM_DOC_NORM_SQL = `regexp_replace(regexp_replace(upper(coalesce(t.numero_doc,'')), '[^0-9A-Z]', '', 'g'), '^0+(?=.)', '')`;
async function tituloDuplicado(db, { cedenteId, sacadoId, numero, excetoIds }) {
  const n = numDocNorm(numero);
  if (!n || !cedenteId || !sacadoId) return null;
  // ids do mesmo sacado/cedente (o próprio + cadastros com o mesmo CPF/CNPJ)
  const mesmos = async (pid) => (await db.query(
    `with p as (select nullif(regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g'),'') as doc from pessoa where id=$1)
     select array_agg(x.id) as ids from pessoa x
      where x.id=$1 or ((select doc from p) is not null and length((select doc from p))>=11
                        and regexp_replace(coalesce(x.cpf_cnpj,''),'\\D','','g')=(select doc from p))`, [Number(pid)])).rows[0].ids || [Number(pid)];
  const ceds = await mesmos(cedenteId), sacs = await mesmos(sacadoId);
  const r = await db.query(
    `select t.id, t.numero_doc, b.numero as bordero_numero, e.nome_fantasia as empresa
       from titulo t join bordero b on b.id=t.bordero_id
       left join empresa e on e.id=b.empresa_id
      where b.cedente_id = any($1::bigint[]) and t.sacado_id = any($2::bigint[])
        and ${NUM_DOC_NORM_SQL} = $3
        and coalesce(t.situacao,'') <> 'C' and coalesce(b.situacao,'') <> 'C' and not coalesce(b.simulacao,false)
        and not (t.id = any($4::bigint[]))
      order by t.id limit 1`,
    [ceds, sacs, n, (excetoIds || []).map(Number).filter(Boolean)]);
  return r.rows[0] || null;
}
function msgDuplicado(numero, dup) {
  return 'O título ' + numero + ' já existe para esse sacado e cedente' +
    (dup && dup.bordero_numero ? ' (borderô ' + dup.bordero_numero + (dup.empresa ? ' ' + dup.empresa : '') + ', nº ' + dup.numero_doc + ')' : '') +
    '. Possível duplicidade.';
}
// duplicidade não bloqueia de vez: devolve 409 com duplicidade=true; o usuário confirma e reenvia com permitir_duplicidade=true
function permiteDup(req) { return !!(req.body && req.body.permitir_duplicidade === true); }
function respDup(res, msgs) {
  return res.status(409).json({ error: msgs.join(' '), duplicidade: true, duplicados: msgs });
}
// mesmo nº repetido para o mesmo sacado dentro da própria lista enviada
function duplicadoNaLista(titulos) {
  const vistos = new Set();
  for (const t of titulos) {
    const n = numDocNorm(t.numero_doc);
    if (!n) continue;
    const k = Number(t.sacado_id) + '|' + n;
    if (vistos.has(k)) return String(t.numero_doc).trim();
    vistos.add(k);
  }
  return null;
}
// limite de "vencido" (último dia útil antes de hoje, horário da Bahia) como literal SQL
async function vencAte() { return `'${ultimoUtilAntes((await query(`select current_date::text as d`)).rows[0].d, FER)}'::date`; }

// POST /importar-duplicata  (corpo = bytes do PDF) -> extrai texto e devolve as duplicatas
router.post('/importar-duplicata', exigeLogin,
  express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: '25mb' }),
  async (req, res) => {
    try {
      const buf = req.body;
      if (!buf || !buf.length) return res.status(400).json({ error: 'Arquivo vazio' });
      // pdf-parse; se ele recusar (ex.: "bad XRef entry"), pdfjs-dist; se nenhum abrir, o navegador lê pela imagem
      let data;
      try { data = await require('../pdf_texto').textoDoPdf(buf); }
      catch (e) { return res.status(422).json({ error: 'PDF com estrutura danificada (' + String(e.message || e) + ')', sem_texto: true }); }
      // PDF sem texto (letras desenhadas como imagem): o navegador lê pela imagem (OCR) e manda o texto
      if (String(data.text || '').replace(/\s+/g, '').length < 20)
        return res.status(422).json({ error: 'PDF sem texto (é imagem)', sem_texto: true });
      const parsed = parseDuplicataText(data.text || '');
      if (!parsed.titulos.length) return res.status(422).json(Object.assign({ error: 'Não reconheci as duplicatas neste PDF (layout diferente) — lance os títulos à mão ou me mande este modelo.' }, parsed));
      res.json(parsed);
    } catch (err) { res.status(500).json({ error: 'Falha ao ler o PDF: ' + String(err.message || err) }); }
  });

// POST /importar-duplicata-texto {texto} -> mesmo parser, com o texto lido da imagem no navegador (OCR)
router.post('/importar-duplicata-texto', exigeLogin, async (req, res) => {
  try {
    const texto = String((req.body && req.body.texto) || '');
    if (texto.replace(/\s+/g, '').length < 20) return res.status(422).json({ error: 'Não consegui ler texto nesta imagem' });
    const parsed = parseDuplicataText(texto);
    if (!parsed.titulos.length) return res.status(422).json(Object.assign({ error: 'Li a imagem, mas não reconheci o valor/vencimento — lance o título à mão ou me mande este modelo.' }, parsed));
    res.json(parsed);
  } catch (err) { res.status(500).json({ error: 'Falha ao interpretar o texto: ' + String(err.message || err) }); }
});

// Rótulos de situação (ver memória cuper-codigos-valores)
const SIT_TITULO = { B: 'Baixado', N: 'Em carteira', C: 'Cancelado', P: 'Prorrogado', I: 'Irrecuperável' };
const SIT_BORDERO = { N: 'Normal', C: 'Cancelado', T: 'Transferido' };
const STATUS_TIT = { A: 'Acompanhado', B: 'Bloqueado', N: 'Normal' };
const labelTitulo = (c) => SIT_TITULO[c] || c || '—';
// Juros pendentes do título (de baixas de juros): gerados − pagos − levados para pendência de prorrogação.
// a = alias da tabela titulo na consulta.
const JPEND_SQL = (a) => `greatest(0, coalesce((select sum(jx.jpend_gerado - jx.jpend_pago) from baixa_titulo jx where jx.titulo_id=${a}.id and jx.estornado=false),0)
  - coalesce((select sum(px.jpend_titulo) from pendencia px where px.titulo_id=${a}.id and px.jpend_titulo > 0),0))`;
async function jurosPendentes(exec, id) {
  const r = (await exec(`select ${JPEND_SQL('t')} as v from titulo t where t.id=$1`, [id])).rows[0];
  return Math.round((Number(r && r.v) || 0) * 100) / 100;
}

// GET /api/operacoes/borderos  -> lista de borderôs com filtros
//   empresa (1|2), q (nome/cnpj do cedente), de, ate (AAAA-MM-DD), limit, offset
router.get('/borderos', async (req, res) => {
  try {
    const where = [];
    const p = [];
    const add = (cond, val) => { p.push(val); where.push(cond.replace('$?', '$' + p.length)); };

    // por padrão lista só borderôs reais; ?simulacao=1 lista só simulações salvas
    if (req.query.simulacao === '1' || req.query.simulacao === 'true') where.push('b.simulacao = true');
    else where.push('coalesce(b.simulacao,false) = false');
    if (req.query.empresa) add('b.empresa_id = $?', Number(req.query.empresa));
    if (req.query.de) add('b.dt_movimentacao >= $?', req.query.de);
    if (req.query.ate) add('b.dt_movimentacao <= $?', req.query.ate);
    if (req.query.q) {
      let c = condBusca(req.query.q, p, { nomes: ['p.nome'], docs: ['p.cpf_cnpj'] });
      // nº do borderô digitado (até 8 dígitos) também acha o borderô pelo número
      const qn = String(req.query.q).trim();
      if (/^\d{1,8}$/.test(qn)) { p.push(qn); c = '(' + (c ? c + ' or ' : '') + 'b.numero::text = $' + p.length + ')'; }
      if (c) where.push(c);
    }
    const wsql = where.length ? 'where ' + where.join(' and ') : '';

    const limit = Math.min(Number(req.query.limit) || 50, 200);
    const offset = Number(req.query.offset) || 0;

    const rows = (await query(
      `select b.id, b.numero, b.empresa_id, e.nome_fantasia as empresa,
              b.cedente_id, p.nome as cedente, b.valor_titulos, b.valor_liquido,
              b.situacao, b.dt_movimentacao, b.nota_fiscal,
              (select count(*) from titulo t where t.bordero_id = b.id) as qtd_titulos,
              (select max(x.dt_envio) from bordero_envio_cedente x where x.bordero_id = b.id and x.ok) as enviado_cedente,
              (select x.email_para from bordero_envio_cedente x where x.bordero_id = b.id and x.ok order by x.dt_envio desc limit 1) as enviado_para
         from bordero b
         join empresa e on e.id = b.empresa_id
         left join pessoa p on p.id = b.cedente_id
         ${wsql}
         order by b.dt_movimentacao desc nulls last, b.id desc
         limit ${limit} offset ${offset}`,
      p
    )).rows;

    const total = (await query(
      `select count(*)::int as n from bordero b left join pessoa p on p.id = b.cedente_id ${wsql}`,
      p
    )).rows[0].n;

    res.json({ total, limit, offset, borderos: rows });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/operacoes/borderos/:id -> borderô + títulos
router.get('/borderos/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(
      `select b.*, e.nome_fantasia as empresa, p.nome as cedente, p.cpf_cnpj as cedente_cpfcnpj,
              p.status as cedente_status, rc.descricao as cedente_restricao
         from bordero b join empresa e on e.id=b.empresa_id
         left join pessoa p on p.id=b.cedente_id
         left join restricao rc on rc.id = p.restricao_id where b.id=$1`, [id]
    )).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });

    const titulos = (await query(
      `select t.id, t.numero_doc, t.sacado_id, s.nome as sacado, t.tipo_doc_id, td.descricao as tipo_doc,
              s.status as sacado_status, rs.descricao as sacado_restricao,
              t.valor_titulo, t.valor_liquido, t.valor_baixa, t.saldo_devedor, coalesce(t.float_dias,0) as float_dias,
              coalesce(t.valor_despesa,0) as valor_despesa, t.dt_vencimento, t.dt_venc_original::text as dt_venc_original, t.dt_baixa, t.situacao, t.era_coringa
         from titulo t
         left join pessoa s on s.id = t.sacado_id
         left join restricao rs on rs.id = s.restricao_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         where t.bordero_id = $1
         order by t.dt_vencimento nulls last, t.id`, [id]
    )).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));

    b.situacao_label = SIT_BORDERO[b.situacao] || b.situacao;
    res.json({ bordero: b, titulos });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /borderos/:id/dados-pdf -> tudo que o PDF do borderô precisa (títulos + recompra + pendências)
router.get('/borderos/:id/dados-pdf', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(
      `select b.*, e.razao_social, e.nome_fantasia, e.cnpj, e.oficial,
              p.nome as cedente, p.cpf_cnpj as cedente_doc,
              coalesce(p.mostra_taxas_pdf,false) as mostra_taxas_pdf
         from bordero b join empresa e on e.id=b.empresa_id
         left join pessoa p on p.id=b.cedente_id where b.id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const titulos = (await query(
      `select t.numero_doc, s.nome as sacado, td.descricao as tipo_doc,
              t.valor_titulo, t.valor_liquido, coalesce(t.float_dias,0) as float_dias,
              t.qtd_dias, coalesce(t.dt_venc_original, t.dt_vencimento)::text as dt_vencimento, t.situacao
         from titulo t left join pessoa s on s.id=t.sacado_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where t.bordero_id=$1 and t.situacao<>'C'
        order by coalesce(t.dt_venc_original, t.dt_vencimento) nulls last, t.id`, [id])).rows;
    const recompra = (await query(
      `select t.numero_doc, s.nome as sacado, e.nome_fantasia as empresa,
              t.valor_titulo, t.dt_vencimento::text as dt_vencimento,
              ((select dt_movimentacao from bordero where id=$1) - t.dt_vencimento) as dias_atraso,
              (select sum(bt.valor) from baixa_titulo bt where bt.titulo_id=t.id and bt.origem='recompra' and bt.estornado=false and (bt.bordero_id=$1 or bt.bordero_id is null)) as valor_recompra,
              (select sum(bt.rec_juros) from baixa_titulo bt where bt.titulo_id=t.id and bt.origem='recompra' and bt.estornado=false and (bt.bordero_id=$1 or bt.bordero_id is null)) as rec_juros,
              (select sum(bt.rec_tarifa) from baixa_titulo bt where bt.titulo_id=t.id and bt.origem='recompra' and bt.estornado=false and (bt.bordero_id=$1 or bt.bordero_id is null)) as rec_tarifa,
              -- saldo devedor logo após esta recompra (baixas anteriores + esta; ignora baixas posteriores)
              (select t.valor_titulo - coalesce(sum(case when bt2.principal <> 0 then bt2.principal else bt2.valor end),0)
                 from baixa_titulo bt2
                where bt2.titulo_id=t.id and bt2.estornado=false
                  and bt2.id <= (select max(bt3.id) from baixa_titulo bt3 where bt3.titulo_id=t.id and bt3.origem='recompra'
                                    and bt3.estornado=false and bt3.bordero_id=$1)) as saldo_apos
         from titulo t join bordero bo on bo.id=t.bordero_id
         join empresa e on e.id=bo.empresa_id
         left join pessoa s on s.id=t.sacado_id
        where t.recompra_bordero_id=$1
        order by t.dt_vencimento nulls last, t.id`, [id])).rows;
    const pendencias = (await query(
      `select pe.sentido, pe.motivo, coalesce(pe.valor_abatido, pe.valor) as valor, e.nome_fantasia as empresa
         from pendencia pe left join empresa e on e.id=pe.empresa_id
        where pe.bordero_abatimento_id=$1 order by pe.id`, [id])).rows;
    res.json({ bordero: b, titulos, recompra, pendencias });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== AVISO DE CESSÃO AOS SACADOS (pedido de aceite) =====

// GET /aviso-modelo -> texto modelo do aviso (editável)
router.get('/aviso-modelo', exigeLogin, async (req, res) => {
  try {
    const r = (await query(`select valor from app_config where chave='aviso_cessao_modelo'`)).rows[0];
    res.json({ modelo: (r && r.valor) || '' });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /aviso-modelo { modelo } -> salva o texto modelo (Diretoria)
router.post('/aviso-modelo', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const modelo = String(req.body.modelo || '');
    await query(`insert into app_config(chave,valor) values ('aviso_cessao_modelo',$1)
                 on conflict (chave) do update set valor=excluded.valor`, [modelo]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /borderos/:id/aviso-dados -> títulos agrupados por sacado + contatos + quem já foi avisado
router.get('/borderos/:id/aviso-dados', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(
      `select b.id, b.numero, b.empresa_id, b.dt_movimentacao::text as dt_movimentacao, b.simulacao,
              e.nome_fantasia, e.cnpj, e.oficial, p.nome as cedente, p.cpf_cnpj as cedente_doc,
              p.email as cedente_email, coalesce(p.cessao_bcc_cedente,false) as cessao_bcc
         from bordero b join empresa e on e.id=b.empresa_id
         left join pessoa p on p.id=b.cedente_id where b.id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const titulos = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento,
              td.descricao as tipo_doc, t.tipo_doc_id, t.sacado_id, t.nosso_numero,
              s.nome as sacado, s.email, s.celular, s.telefone, s.cpf_cnpj as sacado_doc, s.endereco as sacado_endereco
         from titulo t left join pessoa s on s.id=t.sacado_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where t.bordero_id=$1 and t.situacao<>'C'
        order by s.nome, t.dt_vencimento`, [id])).rows;
    const avisados = (await query(
      `select sacado_id, max(dt_envio) as ultimo, string_agg(distinct canal, ',') as canais
         from aviso_cessao where bordero_id=$1 group by sacado_id`, [id])).rows;
    const avMap = {};
    avisados.forEach(a => { avMap[a.sacado_id] = { ultimo: a.ultimo, canais: a.canais }; });
    const grupos = {};
    for (const t of titulos) {
      const k = t.sacado_id;
      if (!grupos[k]) grupos[k] = {
        sacado_id: t.sacado_id, nome: t.sacado, email: t.email || '',
        celular: t.celular || '', telefone: t.telefone || '', sacado_doc: t.sacado_doc || '',
        endereco: t.sacado_endereco || '', avisado: avMap[k] || null, titulos: []
      };
      grupos[k].titulos.push({ id: t.id, numero_doc: t.numero_doc, valor_titulo: t.valor_titulo, dt_vencimento: t.dt_vencimento, tipo_doc: t.tipo_doc, tipo_doc_id: t.tipo_doc_id, nosso_numero: t.nosso_numero || null });
    }
    // arquivos lidos no lançamento (NF/pedido) de cada sacado -> anexos automáticos do e-mail
    const arqs = (await query(
      `select id, nome, mime, tamanho, docs, sacado_ids, drive_id, drive_link, (conteudo is not null) as tem_bytes
         from bordero_arquivo where bordero_id=$1 order by id`, [id])).rows;
    const sacs = Object.values(grupos);
    const envios = (await query(
      `select sacado_id, canal, dt_envio, criado_por, email_de, email_para, email_cco, anexos, enviados
         from aviso_cessao where bordero_id=$1 order by dt_envio desc`, [id])).rows;
    sacs.forEach(g => { g.envios = envios.filter(e => String(e.sacado_id) === String(g.sacado_id)).slice(0, 6); });
    sacs.forEach(g => {
      g.arquivos = arquivosDoSacado(arqs, g, sacs.length).map(a => ({
        id: a.id, nome: a.nome, tamanho: a.tamanho, drive_link: a.drive_link, disponivel: !!(a.drive_id || a.tem_bytes)
      }));
    });
    const modelo = ((await query(`select valor from app_config where chave='aviso_cessao_modelo'`)).rows[0] || {}).valor || '';
    const isNF = !b.oficial;
    res.json({
      bordero: { id: b.id, numero: b.numero, simulacao: b.simulacao, dt_movimentacao: b.dt_movimentacao },
      empresa: { nome: isNF ? 'NF' : (b.nome_fantasia || 'Negocial'), pix: (!isNF && b.oficial) ? (b.cnpj || '') : '' },
      cedente: b.cedente || '', cedente_doc: b.cedente_doc || '', modelo,
      cedente_bcc: (b.cessao_bcc && b.cedente_email) ? String(b.cedente_email).trim() : '',
      contas_email: mail.accounts().map(a => ({ id: a.id, nome: a.nome })),
      sacados: sacs
    });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// Quais arquivos do borderô são deste sacado:
// 1) o arquivo diz de que sacado veio; 2) diz de que títulos veio; 3) arquivos antigos (sem essa
// informação): o nº da NF dos títulos aparece no nome do arquivo; ou o borderô só tem esse sacado.
function baseDoc(n) { return String(n || '').trim().replace(/[-\/ ]+[A-Z0-9]{1,3}$/i, '').replace(/\D/g, '').replace(/^0+/, ''); }
function arquivosDoSacado(arqs, g, nSacados) {
  const meusDocs = new Set(g.titulos.map(t => String(t.numero_doc || '').trim().toUpperCase()));
  const bases = new Set(g.titulos.map(t => baseDoc(t.numero_doc)).filter(x => x.length >= 3));
  return arqs.filter(a => {
    if (a.sacado_ids && a.sacado_ids.length) return a.sacado_ids.map(String).includes(String(g.sacado_id));
    if (a.docs && a.docs.length) return a.docs.some(d => meusDocs.has(String(d).trim().toUpperCase()) || bases.has(baseDoc(d)));
    const nums = (String(a.nome).match(/\d+/g) || []).map(x => x.replace(/^0+/, ''));
    if (nums.some(x => bases.has(x))) return true;
    return nSacados === 1;
  });
}
async function bytesDoArquivo(a) {
  if (a.conteudo) return a.conteudo;
  if (!a.drive_id) throw new Error('o arquivo "' + a.nome + '" não está guardado');
  const tok = await googleRt.accessToken();
  const r = await fetch('https://www.googleapis.com/drive/v3/files/' + encodeURIComponent(a.drive_id) + '?alt=media',
    { headers: { Authorization: 'Bearer ' + tok } });
  if (!r.ok) throw new Error('não consegui baixar "' + a.nome + '" do Google Drive (' + r.status + ')');
  return Buffer.from(await r.arrayBuffer());
}
function nomeArquivo(s) { return String(s || 'arquivo').replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120) || 'arquivo'; }

// POST /borderos/:id/aviso-email -> envia o aviso de cessão ao sacado pelo servidor (SMTP da Negocial),
// com a carta e os boletos em PDF e as NFs/pedidos do borderô anexados; registra como avisado.
// { sacado_id, titulo_ids, acct, to, bcc, assunto, texto, carta_html, boletos_html, arquivo_ids }
router.post('/borderos/:id/aviso-email', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sacadoId = Number(req.body.sacado_id);
    if (!sacadoId) return res.status(400).json({ error: 'Sacado inválido' });
    const to = String(req.body.to || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+(\s*[,;]\s*[^@\s]+@[^@\s]+\.[^@\s]+)*$/.test(to)) return res.status(400).json({ error: 'E-mail do sacado inválido' });
    const bcc = String(req.body.bcc || '').trim();
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    const texto = String(req.body.texto || '');
    const anexos = [];
    // carta e boletos: HTML -> PDF
    const htmls = [];
    if (req.body.carta_html) htmls.push({ nome: 'Aviso de cessão.pdf', html: String(req.body.carta_html) });
    if (req.body.boletos_html) htmls.push({ nome: 'Boletos.pdf', html: String(req.body.boletos_html) });
    if (htmls.length) {
      try { (await htmlsParaPdf(htmls)).forEach(p => anexos.push({ filename: p.nome, content: p.buffer, contentType: 'application/pdf' })); }
      catch (e) { return res.status(502).json({ error: 'Não consegui gerar o PDF da carta/boletos no servidor: ' + String(e.message || e).split('\n')[0] }); }
    }
    // arquivos do borderô (NF, pedido): bytes do banco ou do Google Drive
    const arqIds = Array.isArray(req.body.arquivo_ids) ? req.body.arquivo_ids.map(Number).filter(Boolean) : [];
    if (arqIds.length) {
      const arqs = (await query(`select id, nome, mime, conteudo, drive_id from bordero_arquivo where bordero_id=$1 and id = any($2::bigint[]) order by id`, [id, arqIds])).rows;
      for (const a of arqs) {
        try { anexos.push({ filename: nomeArquivo(a.nome), content: await bytesDoArquivo(a), contentType: a.mime || undefined }); }
        catch (e) { return res.status(502).json({ error: 'Anexo: ' + e.message }); }
      }
    }
    const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#141414">' +
      texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</div>';
    const r = await mail.enviar(req.body.acct, {
      to: to.replace(/;/g, ','), bcc: bcc ? bcc.replace(/;/g, ',') : undefined, subject: String(req.body.assunto || 'Aviso de cessão de títulos').slice(0, 300),
      text: texto, html, attachments: anexos,
      assinatura: req.body.assinatura === false ? null : await mail.assinaturaDe(req.user)
    });
    if (r.aceitos && !r.aceitos.length) return res.status(502).json({ error: 'O servidor de e-mail recusou o destinatário: ' + (r.recusados || []).join(', ') });
    const enviados = r.copiaEnviados ? r.pastaEnviados : ('não gravou: ' + (r.erroEnviados || 'pasta Enviados não encontrada'));
    await query(
      `insert into aviso_cessao (bordero_id, sacado_id, titulo_ids, canal, texto, criado_por, email_de, email_para, email_cco, anexos, enviados, message_id)
       values ($1,$2,$3,'email',$4,$5,$6,$7,$8,$9,$10,$11)`,
      [id, sacadoId, titIds, texto.slice(0, 4000), (req.user && req.user.nome) || null,
       r.conta, to, bcc || null, anexos.map(a => a.filename), enviados, r.id || null]);
    res.json({ ok: true, conta: r.conta, para: to, cco: bcc || '', anexos: anexos.map(a => a.filename), copia_enviados: r.copiaEnviados,
      pasta_enviados: r.pastaEnviados, erro_enviados: r.erroEnviados, aceitos: r.aceitos, resposta: r.resposta, quando: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /borderos/:id/envio-cedente -> e-mail do cedente (e do responsável financeiro), contas e envios anteriores
router.get('/borderos/:id/envio-cedente', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(
      `select b.id, p.nome as cedente, p.email as cedente_email, rf.email as rf_email,
              coalesce(nullif(p.celular,''), nullif(p.telefone,''), nullif(rf.celular,''), '') as celular
         from bordero b left join pessoa p on p.id=b.cedente_id
         left join pessoa rf on rf.id=p.resp_financeiro_id where b.id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const para = [];
    [b.cedente_email, b.rf_email].forEach(e => String(e || '').split(/[,;\s]+/).forEach(x => {
      x = x.trim(); if (x && x.includes('@') && !para.some(y => y.toLowerCase() === x.toLowerCase())) para.push(x);
    }));
    const envios = (await query(
      `select dt_envio, criado_por, email_de, email_para, email_cco, anexos, enviados, ok, erro, aceitos, recusados
         from bordero_envio_cedente where bordero_id=$1 order by dt_envio desc limit 8`, [id])).rows;
    const temSig = !!(await mail.assinaturaDe(req.user));
    res.json({ cedente: b.cedente || '', para: para.join(', '), celular: b.celular || '', envios, tem_assinatura: temSig,
      contas_email: mail.accounts().map(a => ({ id: a.id, nome: a.nome })) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/envio-cedente { acct, to, bcc, assunto, texto, arquivo, pdf_html }
// -> envia o borderô em PDF ao cedente pelo SMTP da Negocial (cópia em Enviados) e registra o envio
router.post('/borderos/:id/envio-cedente', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const existe = (await query(`select id from bordero where id=$1`, [id])).rows[0];
    if (!existe) return res.status(404).json({ error: 'Borderô não encontrado' });
    const to = String(req.body.to || '').trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+(\s*[,;]\s*[^@\s]+@[^@\s]+\.[^@\s]+)*$/.test(to)) return res.status(400).json({ error: 'E-mail do cedente inválido' });
    const bcc = String(req.body.bcc || '').trim();
    const texto = String(req.body.texto || '');
    if (!req.body.pdf_html) return res.status(400).json({ error: 'Faltou o borderô' });
    const nomePdf = nomeArquivo(String(req.body.arquivo || 'Borderô.pdf').replace(/\.pdf$/i, '')) + '.pdf';
    let anexos;
    try { anexos = (await htmlsParaPdf([{ nome: nomePdf, html: String(req.body.pdf_html) }])).map(p => ({ filename: p.nome, content: p.buffer, contentType: 'application/pdf' })); }
    catch (e) { return res.status(502).json({ error: 'Não consegui gerar o PDF do borderô no servidor: ' + String(e.message || e).split('\n')[0] }); }
    const html = '<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#141414">' +
      texto.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\n/g, '<br>') + '</div>';
    const assunto = String(req.body.assunto || 'Envio de borderô').slice(0, 300);
    const quem = (req.user && req.user.nome) || null;
    // toda tentativa fica registrada (também as que falham), para dar para conferir depois
    const registra = (campos) => query(
      `insert into bordero_envio_cedente (bordero_id, criado_por, email_de, email_para, email_cco, assunto, texto, anexos,
                                          enviados, message_id, ok, erro, aceitos, recusados, resposta)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [id, quem, campos.de || null, to, bcc || null, assunto, texto.slice(0, 4000), anexos.map(a => a.filename),
       campos.enviados || null, campos.message_id || null, !!campos.ok, campos.erro || null,
       campos.aceitos || null, campos.recusados || null, campos.resposta || null]).catch(e => console.error('[envio-cedente] log:', e.message));
    let r;
    try {
      r = await mail.enviar(req.body.acct, {
        to: to.replace(/;/g, ','), bcc: bcc ? bcc.replace(/;/g, ',') : undefined, subject: assunto,
        text: texto, html, attachments: anexos,
        assinatura: req.body.assinatura === false ? null : await mail.assinaturaDe(req.user)
      });
    } catch (e) {
      const erro = String(e.message || e).slice(0, 300);
      await registra({ ok: false, erro });
      return res.status(502).json({ error: erro });
    }
    const enviados = r.copiaEnviados ? r.pastaEnviados : ('não gravou: ' + (r.erroEnviados || 'pasta Enviados não encontrada'));
    const ok = !(r.aceitos && !r.aceitos.length);
    await registra({ ok, de: r.conta, enviados, message_id: r.id, aceitos: r.aceitos, recusados: r.recusados, resposta: r.resposta,
      erro: ok ? null : 'O servidor de e-mail recusou: ' + (r.recusados || []).join(', ') });
    if (!ok) return res.status(502).json({ error: 'O servidor de e-mail recusou o destinatário: ' + (r.recusados || []).join(', ') });
    res.json({ ok: true, conta: r.conta, para: to, cco: bcc || '', anexos: anexos.map(a => a.filename), copia_enviados: r.copiaEnviados,
      pasta_enviados: r.pastaEnviados, erro_enviados: r.erroEnviados, aceitos: r.aceitos || [], recusados: r.recusados || [],
      quando: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/avisos { sacado_id, titulo_ids, canal, texto } -> registra o envio no log
router.post('/borderos/:id/avisos', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sacadoId = Number(req.body.sacado_id);
    if (!sacadoId) return res.status(400).json({ error: 'Sacado inválido' });
    const titIds = Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids.map(Number).filter(Boolean) : [];
    const canal = ['email', 'whatsapp', 'ambos'].includes(req.body.canal) ? req.body.canal : 'ambos';
    const texto = String(req.body.texto || '').slice(0, 4000);
    await query(
      `insert into aviso_cessao (bordero_id, sacado_id, titulo_ids, canal, texto, criado_por)
       values ($1,$2,$3,$4,$5,$6)`,
      [id, sacadoId, titIds, canal, texto, (req.user && req.user.nome) || null]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /borderos/:id/avisos -> histórico de avisos do borderô
router.get('/borderos/:id/avisos', exigeLogin, async (req, res) => {
  try {
    const rows = (await query(
      `select a.id, a.sacado_id, s.nome as sacado, a.canal, a.dt_envio, a.criado_por,
              array_length(a.titulo_ids,1) as qtd_titulos
         from aviso_cessao a left join pessoa s on s.id=a.sacado_id
        where a.bordero_id=$1 order by a.dt_envio desc`, [Number(req.params.id)])).rows;
    res.json({ avisos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /api/operacoes/resumo -> números para o topo do módulo
router.get('/resumo', async (req, res) => {
  try {
    const emp = req.query.empresa ? ' where empresa_id = ' + Number(req.query.empresa) : '';
    const r = (await query(
      `select count(*)::int as borderos,
              coalesce(sum(valor_titulos),0) as valor_titulos
         from bordero${emp}`
    )).rows[0];
    res.json(r);
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /api/operacoes/cedentes?q= -> busca cedentes (nome/CNPJ) com as taxas, p/ simulador e lançamento
router.get('/cedentes', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ cedentes: [] });
    const params = [];
    const cond = condBusca(q, params, { nomes: ['nome'], docs: ['cpf_cnpj'] });
    const inicio = ordemInicio(q, params, 'nome');
    const rows = (await query(
      `select id, nome, cpf_cnpj,
              coalesce(taxa_fator,0)    as taxa_desagio,
              coalesce(taxa_comissao,0) as taxa_advalorem,
              coalesce(taxa_despesa,0)  as taxa_despesa,
              coalesce(taxa_juros,0)    as taxa_juros,
              coalesce(float_padrao,0)  as float_padrao,
              status, inativo,
              coalesce(doc_contrato_social,false) as doc_contrato_social,
              coalesce(doc_contrato_fomento,false) as doc_contrato_fomento,
              coalesce(doc_id_socios,false) as doc_id_socios,
              coalesce(doc_cartao_cnpj,false) as doc_cartao_cnpj,
              (select coalesce(json_agg(json_build_object(
                 'tipo_doc_id', tt.tipo_doc_id, 'taxa_fator', tt.taxa_fator, 'taxa_comissao', tt.taxa_comissao,
                 'taxa_juros', tt.taxa_juros, 'taxa_prorroga', tt.taxa_prorroga, 'taxa_despesa', tt.taxa_despesa,
                 'float_padrao', tt.float_padrao)), '[]'::json)
                 from pessoa_taxa_tipo tt where tt.pessoa_id = pessoa.id) as taxas_tipo
         from pessoa
        where eh_cedente and ${cond}${req.query.ativos === '1' ? ' and not coalesce(inativo,false)' : ''}
        order by inativo asc, ${inicio} desc, nome
        limit 20`,
      params
    )).rows;
    res.json({ cedentes: rows });
  } catch (err) {
    res.status(500).json({ error: String(err.message || err) });
  }
});

// GET /cedentes/:id/recompra -> títulos vencidos e em aberto do cedente (p/ recompra no borderô/simulação)
router.get('/cedentes/:id/recompra', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const empresa = req.query.empresa ? Number(req.query.empresa) : null;
    const p = [id];
    let empCond = '';
    if (empresa) { p.push(empresa); empCond = ` and b.empresa_id = $${p.length}`; }
    if (Number(req.query.exceto)) { p.push(Number(req.query.exceto)); empCond += ` and t.bordero_id <> $${p.length}`; }
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento,
              (current_date - t.dt_vencimento) as dias_atraso,
              t.situacao, t.tipo_doc_id, td.descricao as tipo_doc,
              b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa,
              s.nome as sacado,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_devedor, coalesce(t.valor_baixa,0) as valor_baixa,
              (t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005) as parcial,
              (select max(dt_baixa)::text from baixa_titulo bt where bt.titulo_id=t.id and bt.estornado=false) as ult_baixa,
              ${JPEND_SQL('t')} as juros_pendentes
         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa s on s.id = t.sacado_id
         left join tipo_documento td on td.id = t.tipo_doc_id
        where b.cedente_id = $1 and t.situacao in ('N','P') and coalesce(b.situacao,'') <> 'C' and not coalesce(b.simulacao,false)
          and t.dt_vencimento is not null${empCond}
        order by t.dt_vencimento, t.id
        limit 500`, p)).rows;
    const total = rows.reduce((a, r) => a + Number(r.valor_titulo || 0), 0);
    const ced = (await query(`select coalesce(taxa_juros,0) as j, coalesce(taxa_prorroga,0) as pr, coalesce(taxa_despesa,0) as desp from pessoa where id=$1`, [id])).rows[0] || {};
    // por tipo de documento: tarifa (taxa_despesa) e juros de prorrogação específicos do cedente, se cadastrados
    const tarPorTipo = {}, jurosPorTipo = {};
    try {
      (await query(`select tipo_doc_id, coalesce(taxa_despesa,0) as tarifa, coalesce(taxa_prorroga,0) as pr from pessoa_taxa_tipo where pessoa_id=$1`, [id])).rows
        .forEach(r => { tarPorTipo[r.tipo_doc_id] = Number(r.tarifa) || 0; if (Number(r.pr)) jurosPorTipo[r.tipo_doc_id] = Number(r.pr); });
    } catch (e) { /* tabela pode não existir em bases antigas */ }
    const jurosPref = Number(ced.pr) || Number(ced.j) || 0; // prorrogação de preferência, senão juros
    res.json({ titulos: rows, total, taxa_juros: jurosPref, taxa_juros_base: Number(ced.j) || 0, taxa_despesa: Number(ced.desp) || 0, tarifa_por_tipo: tarPorTipo, juros_por_tipo: jurosPorTipo });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// Aplica recompra e pendências a um borderô (no lançamento e ao refazer pelo Alterar borderô).
// recVals {titulo_id: valor recomprado}; recDet {titulo_id: {juros, taxa}} (encargos por título, opcional).
// Grava valor_recompra (com encargos), valor_recompra_juros (encargos) e valor_pendencias no borderô.
async function aplicarVinculos(client, o) {
  const { bId, cedenteId, dtMov, simulacao, numero } = o;
  const recompraIds = (o.recompraIds || []).map(Number).filter(Boolean);
  const pendenciaIds = (o.pendenciaIds || []).map(Number).filter(Boolean);
  const recVals = (o.recVals && typeof o.recVals === 'object') ? o.recVals : {};
  const recDet = (o.recDet && typeof o.recDet === 'object') ? o.recDet : {};
  const quem = (o.user && o.user.nome) || null;
  let recompraTotal = 0, detJuros = 0, detTaxas = 0, temDet = false, detJurosPend = 0;
  if (recompraIds.length) {
    const rows = (await client.query(
      `select id, valor_titulo, coalesce(saldo_devedor,valor_titulo) as saldo from titulo
        where id = any($1::bigint[]) and situacao in ('N','P')
          and bordero_id in (select id from bordero where cedente_id=$2)`,
      [recompraIds, cedenteId])).rows;
    for (const r of rows) {
      const saldo = Number(r.saldo);
      let val = recVals[r.id] != null && recVals[r.id] !== '' ? Math.max(0, Number(recVals[r.id])) : saldo;
      if (val > saldo) val = saldo;
      if (val <= 0.005) continue;
      val = Math.round(val * 100) / 100;
      const totalRec = val >= saldo - 0.005;
      const det = recDet[r.id] || null;
      // juros negativo = deságio por antecipação (título a vencer): devolve ao cedente, nunca mais que o valor recomprado
      const jur = det ? Math.max(-val, Math.round((Number(det.juros) || 0) * 100) / 100) : null;
      const tar = det ? Math.max(0, Math.round((Number(det.taxa) || 0) * 100) / 100) : null;
      // juros pendentes de baixa de juros anterior: entram sempre na recompra, somados aos juros
      const jpend = await jurosPendentes((sql, prm) => client.query(sql, prm), r.id);
      if (det) { temDet = true; detJuros += jur + jpend; detTaxas += tar; }
      else if (jpend > 0) detJurosPend += jpend;
      await client.query(
        `insert into baixa_titulo (titulo_id, dt_baixa, valor, principal, pagante, tipo, origem, criado_por, bordero_id, rec_juros, rec_tarifa, jpend_pago)
         values ($1,$2::date,$3,$3,'cedente',$4,'recompra',$5,$6,$7,$8,$9)`,
        [r.id, dtMov, val, totalRec ? 'total' : 'parcial', quem, bId, jur != null ? r2(jur + jpend) : (jpend > 0 ? jpend : null), tar, jpend]);
      await client.query(`update titulo set recompra_bordero_id=$2, recompra_situacao_ant=coalesce(recompra_situacao_ant,situacao) where id=$1`, [r.id, bId]);
      await recalcTituloBaixas(client, r.id);
      recompraTotal += val;
      // título recomprado com boleto registrado -> pedido de baixa (02) na próxima remessa
      await criarInstrucao((sql, prm) => client.query(sql, prm), { titulo_id: r.id, ocorrencia: '02',
        origem: 'recompra', obs: 'Recompra pelo cedente', criado_por: quem });
    }
    recompraTotal = Math.round(recompraTotal * 100) / 100;
  }
  // juros de atualização + tarifas: por título quando veio o detalhe; senão os totais enviados
  const recompraJuros = temDet ? detJuros + detJurosPend : Math.max(0, Number(o.recompraJuros) || 0) + detJurosPend;
  const recompraTaxas = temDet ? detTaxas : Math.max(0, Number(o.recompraTaxas) || 0);
  const recompraEncargos = Math.round((recompraJuros + recompraTaxas) * 100) / 100;
  const recompraComJuros = Math.round((recompraTotal + recompraEncargos) * 100) / 100;

  // pendências do cliente abatidas direto no borderô
  let pendNet = 0; // >0 reduz o que paga ao cedente (cedente deve); <0 aumenta (factoring deve)
  if (pendenciaIds.length) {
    const prs = (await client.query(
      `select id, sentido, coalesce(saldo, valor) as valor from pendencia
        where id = any($1::bigint[]) and status='A' and cedente_id=$2`, [pendenciaIds, cedenteId])).rows;
    for (const pr of prs) {
      pendNet += (pr.sentido === 'F' ? -1 : 1) * (Number(pr.valor) || 0);
      await client.query(
        `update pendencia set status='R', dt_resolucao=now(), bordero_abatimento_id=$3,
           valor_abatido=coalesce(saldo, valor), saldo=0,
           obs_resolucao=concat($1::text, ' ', $4::text) where id=$2`,
        [simulacao ? 'Abatida na simulação' : 'Abatida no borderô', pr.id, bId, simulacao ? ('#' + bId) : String(numero)]);
    }
    pendNet = Math.round(pendNet * 100) / 100;
  }
  await client.query(`update bordero set valor_recompra=$1, valor_recompra_juros=$2, valor_pendencias=$3 where id=$4`,
    [recompraComJuros, recompraEncargos, pendNet, bId]);
  return { recompraTotal, recompraEncargos, recompraComJuros, pendNet };
}

// POST /borderos -> lança um borderô novo (a simulação vira borderô de verdade)
router.post('/borderos', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const empresa = Number(req.body.empresa_id);
    if (![1, 2].includes(empresa)) return res.status(400).json({ error: 'Empresa inválida' });
    const cedenteId = Number(req.body.cedente_id);
    if (!cedenteId) return res.status(400).json({ error: 'Escolha o cedente' });
    const dtMov = String(req.body.dt_movimentacao || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dtMov)) return res.status(400).json({ error: 'Data do borderô inválida' });
    const tipoDocId = Number(req.body.tipo_doc_id) || null;
    if (!tipoDocId) return res.status(400).json({ error: 'Escolha o tipo de documento (não misture tipos no mesmo borderô)' });
    const pDes = Number(req.body.perc_desagio) || 0, pAdv = Number(req.body.perc_comissao) || 0;
    const pIof = req.body.perc_iof != null ? Number(req.body.perc_iof) : 1.88;
    const pIofAd = req.body.perc_iof_adicional != null ? Number(req.body.perc_iof_adicional) : 0.38;
    const despPad = Number(req.body.valor_despesa) || 0;
    const titulos = Array.isArray(req.body.titulos) ? req.body.titulos : [];
    if (!titulos.length) return res.status(400).json({ error: 'Lance ao menos um título' });
    const recompraIds = Array.isArray(req.body.recompra_ids) ? req.body.recompra_ids.map(Number).filter(Boolean) : [];
    const recompraJuros = Math.max(0, Number(req.body.recompra_juros) || 0);
    const recompraTaxas = Math.max(0, Number(req.body.recompra_taxas) || 0); // tarifas de título na recompra (por título, editáveis)
    const pendenciaIds = Array.isArray(req.body.pendencia_ids) ? req.body.pendencia_ids.map(Number).filter(Boolean) : [];
    const simulacao = req.body.simulacao === true;
    for (const t of titulos) {
      if (!(Number(t.valor_titulo) > 0)) return res.status(400).json({ error: 'Há título com valor inválido' });
      const venc = String(t.dt_vencimento || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return res.status(400).json({ error: 'Há título sem vencimento válido' });
      if (venc < dtMov) return res.status(400).json({ error: 'Há título com vencimento anterior à data do borderô' });
      if (!Number(t.sacado_id)) return res.status(400).json({ error: 'Há título sem sacado' });
    }

    // aviso de duplicidade (mesmo nº + sacado + cedente): lança só se o usuário confirmar
    if (!permiteDup(req)) {
      const msgs = [];
      const repetido = duplicadoNaLista(titulos);
      if (repetido) msgs.push('O título ' + repetido + ' está lançado duas vezes para o mesmo sacado neste borderô.');
      for (const t of titulos) {
        const dup = await tituloDuplicado(client, { cedenteId, sacadoId: t.sacado_id, numero: t.numero_doc });
        if (dup) msgs.push(msgDuplicado(String(t.numero_doc).trim(), dup));
      }
      if (msgs.length) return respDup(res, msgs);
    }
    await client.query('begin');
    const bId = Number((await client.query(`select coalesce(max(id),0)+1 as n from bordero`)).rows[0].n);
    // simulação não consome número de borderô; recebe número só ao ser efetivada
    const numero = simulacao ? null : Number((await client.query(`select coalesce(max(numero),0)+1 as n from bordero where empresa_id=$1`, [empresa])).rows[0].n);
    let tId = Number((await client.query(`select coalesce(max(id),0)+1 as n from titulo`)).rows[0].n);

    await client.query(
      `insert into bordero (id, numero, empresa_id, cedente_id, tipo, situacao, origem,
         perc_desagio, perc_comissao, perc_iof, perc_iof_adicional, dt_digitacao, dt_movimentacao, pago, simulacao)
       values ($1,$2,$3,$4,'D','N','M',$5,$6,$7,$8,current_date,$9::date,false,$10)`,
      [bId, numero, empresa, cedenteId, pDes, pAdv, pIof, pIofAd, dtMov, simulacao]);

    for (const t of titulos) {
      const valor = Number(t.valor_titulo), floatD = Number(t.float_dias) || 0;
      const venc = String(t.dt_vencimento).slice(0, 10);
      const dias = diasEntre(dtMov, vencEfetivo(venc, floatD));
      const c = calcTitulo(valor, dias, pDes, pAdv, pIof, pIofAd, despPad);
      await client.query(
        `insert into titulo (id, bordero_id, sacado_id, tipo_doc_id, numero_doc, valor_titulo,
           valor_f_compra, valor_comissao, valor_iof, valor_despesa, valor_liquido, qtd_dias, float_dias,
           situacao, situacao_cobranca_id, dt_vencimento, dt_digitacao)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'N',
           (select id from situacao_cobranca where nome='Em carteira'),$14::date,current_date)`,
        [tId, bId, Number(t.sacado_id), tipoDocId, t.numero_doc ? String(t.numero_doc) : null, valor,
          c.fator, c.adval, c.iofTotal, c.desp, c.liquido, dias, floatD, venc]);
      tId++;
    }

    const vinc = await aplicarVinculos(client, {
      bId, cedenteId, dtMov, simulacao, numero, recompraIds, recompraJuros, recompraTaxas, pendenciaIds,
      recVals: req.body.recompra_valores, recDet: req.body.recompra_detalhe, user: req.user });
    const recompraTotal = vinc.recompraTotal;
    await recalcBordero(bId, client.query.bind(client));
    // confirmou o borderô = pago ao cedente (líquido dos títulos - recompra(+juros) - pendências)
    if (!simulacao) await pagarAutomatico(bId, client.query.bind(client));
    await client.query('commit');
    res.json({ ok: true, bordero_id: bId, numero, simulacao, recompra: vinc.recompraComJuros, pendencias: pendenciaIds.length });
  } catch (err) {
    try { await client.query('rollback'); } catch (e) {}
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// Estorna a recompra e as pendências vinculadas a um borderô/simulação (devolve à origem)
async function estornarVinculos(bId, exec) {
  const cli = { query: exec };
  // títulos recomprados por este borderô
  const tids = (await exec(`select id from titulo where recompra_bordero_id=$1`, [bId])).rows;
  for (const t of tids) {
    // estorna as baixas de recompra e recomputa o saldo/situação do título
    await exec(`update baixa_titulo set estornado=true, estornado_em=now()
                 where titulo_id=$1 and origem='recompra' and estornado=false and (bordero_id=$2 or bordero_id is null)`, [t.id, bId]);
    await recalcTituloBaixas(cli, t.id);
    await exec(`update titulo set recompra_bordero_id=null, recompra_situacao_ant=null where id=$1`, [t.id]);
  }
  // reabre as pendências abatidas
  await exec(
    `update pendencia set status='A', dt_resolucao=null, obs_resolucao=null, bordero_abatimento_id=null,
        saldo = case when valor_abatido is null then saldo else coalesce(saldo,0) + valor_abatido end, valor_abatido=null
      where bordero_abatimento_id=$1`, [bId]);
}

// Separa os títulos escolhidos de uma simulação salva num borderô próprio (ainda como simulação) e devolve
// o id dele. O restante continua na simulação original, com o mesmo #id. Pedido do Leo, 23/12/2026.
// Os títulos mudam de borderô mantendo o próprio id: boleto emitido e histórico vão junto.
async function separarTitulosDaSimulacao(client, b, escolhidos, restantes, levaVinculos) {
  const ids = escolhidos.map(t => Number(t.id));
  const novoId = Number((await client.query(`select coalesce(max(id),0)+1 as n from bordero`)).rows[0].n);
  await client.query(
    `insert into bordero (id, empresa_id, cedente_id, conta_cedente_id, agente_id, tipo, situacao, origem,
       perc_desagio, perc_comissao, perc_iof, perc_iof_adicional, dt_digitacao, dt_movimentacao, pago, simulacao)
     select $2, empresa_id, cedente_id, conta_cedente_id, agente_id, tipo, situacao, origem,
       perc_desagio, perc_comissao, perc_iof, perc_iof_adicional, current_date, dt_movimentacao, false, true
       from bordero where id=$1`, [b.id, novoId]);
  await client.query(`update titulo set bordero_id=$2 where bordero_id=$1 and id = any($3::bigint[])`, [b.id, novoId, ids]);

  if (levaVinculos) {
    await client.query(
      `update baixa_titulo set bordero_id=$2 where origem='recompra' and estornado=false
          and (bordero_id=$1 or (bordero_id is null and titulo_id in (select id from titulo where recompra_bordero_id=$1)))`, [b.id, novoId]);
    await client.query(`update titulo set recompra_bordero_id=$2 where recompra_bordero_id=$1`, [b.id, novoId]);
    await client.query(`update pendencia set bordero_abatimento_id=$2 where bordero_abatimento_id=$1`, [b.id, novoId]);
    await client.query(
      `update bordero n set valor_recompra=o.valor_recompra, valor_recompra_juros=o.valor_recompra_juros, valor_pendencias=o.valor_pendencias
         from bordero o where o.id=$1 and n.id=$2`, [b.id, novoId]);
    await client.query(`update bordero set valor_recompra=0, valor_recompra_juros=0, valor_pendencias=0 where id=$1`, [b.id]);
  }

  // arquivos lidos: vão com os seus títulos; o que serve aos dois lados (mesma NF em parcelas, PDF com
  // vários títulos, arquivo sem identificação) fica na simulação e ganha uma cópia no borderô
  const arqs = (await client.query(`select id, docs, sacado_ids from bordero_arquivo where bordero_id=$1 order by id`, [b.id])).rows;
  for (const a of arqs) {
    let vai = arquivoEhDosTitulos(a, escolhidos), fica = arquivoEhDosTitulos(a, restantes);
    if (!vai && !fica) vai = fica = true;
    if (vai && fica) {
      await client.query(
        `insert into bordero_arquivo (bordero_id, nome, mime, tamanho, conteudo, docs, sacado_ids, drive_id, drive_link, enviado_em, criado_em)
         select $2, nome, mime, tamanho, conteudo, docs, sacado_ids, drive_id, drive_link, enviado_em, criado_em
           from bordero_arquivo where id=$1`, [a.id, novoId]);
    } else if (vai) await client.query(`update bordero_arquivo set bordero_id=$2 where id=$1`, [a.id, novoId]);
  }

  // avisos de cessão já enviados: continuam valendo para os que viram borderô e para os que ficam
  const noNovo = new Set(ids.map(String)), noResto = new Set(restantes.map(t => String(t.id)));
  const sacNovo = new Set(escolhidos.map(t => String(t.sacado_id))), sacResto = new Set(restantes.map(t => String(t.sacado_id)));
  const avisos = (await client.query(`select id, sacado_id, titulo_ids from aviso_cessao where bordero_id=$1 order by id`, [b.id])).rows;
  for (const v of avisos) {
    const todos = (v.titulo_ids || []).map(String);
    const idsVao = todos.filter(x => noNovo.has(x)), idsFicam = todos.filter(x => !noNovo.has(x));
    const vai = todos.length ? idsVao.length > 0 : sacNovo.has(String(v.sacado_id));
    const fica = todos.length ? idsFicam.some(x => noResto.has(x)) : sacResto.has(String(v.sacado_id));
    if (!vai) continue;
    if (!fica) { await client.query(`update aviso_cessao set bordero_id=$2 where id=$1`, [v.id, novoId]); continue; }
    await client.query(
      `insert into aviso_cessao (bordero_id, sacado_id, titulo_ids, canal, texto, criado_por, dt_envio, email_de, email_para, email_cco, anexos, enviados, message_id)
       select $2, sacado_id, $3::bigint[], canal, texto, criado_por, dt_envio, email_de, email_para, email_cco, anexos, enviados, message_id
         from aviso_cessao where id=$1`, [v.id, novoId, idsVao]);
    await client.query(`update aviso_cessao set titulo_ids=$2::bigint[] where id=$1`, [v.id, idsFicam]);
  }
  await recalcBordero(b.id, client.query.bind(client));
  return novoId;
}

// Este arquivo é de algum destes títulos? Pelo nº do documento (parcelas da mesma NF contam juntas) e,
// se o arquivo não diz o nº, pelo sacado.
function arquivoEhDosTitulos(a, titulos) {
  const norm = v => String(v || '').trim().toUpperCase();
  if (a.docs && a.docs.length) {
    const docs = new Set(a.docs.map(norm)), bases = new Set(a.docs.map(baseDoc).filter(x => x.length >= 3));
    return titulos.some(t => docs.has(norm(t.numero_doc)) || bases.has(baseDoc(t.numero_doc)));
  }
  const sacs = new Set((a.sacado_ids || []).map(String));
  return titulos.some(t => sacs.has(String(t.sacado_id)));
}

// IOF % a.a. gravado no borderô: 0 é escolha do usuário (não cobrar) e vale; só o vazio usa o padrão.
function pIofGravado(v) { return v != null ? Number(v) : 1.88; }

// Muda a data de uma simulação que está virando borderô: refaz prazo, deságio e IOF de cada título e
// passa a recompra para a mesma data (os encargos da recompra ficam como foram combinados na simulação).
async function aplicarDataNaSimulacao(client, b, id, dtMov) {
  const pIof = pIofGravado(b.perc_iof);
  const pIofAd = b.perc_iof_adicional != null ? Number(b.perc_iof_adicional) : 0.38;
  const ts = (await client.query(
    `select id, valor_titulo, coalesce(valor_despesa,0) as desp, coalesce(float_dias,0) as fl, dt_vencimento::text as venc
       from titulo where bordero_id=$1 and coalesce(situacao,'')<>'C'`, [id])).rows;
  for (const t of ts) {
    const dias = diasEntre(dtMov, vencEfetivo(t.venc, Number(t.fl)));
    const c = calcTitulo(Number(t.valor_titulo), dias, Number(b.perc_desagio) || 0, Number(b.perc_comissao) || 0, pIof, pIofAd, Number(t.desp));
    await client.query(
      `update titulo set valor_f_compra=$2, valor_comissao=$3, valor_iof=$4, valor_despesa=$5, valor_liquido=$6, qtd_dias=$7 where id=$1`,
      [t.id, c.fator, c.adval, c.iofTotal, c.desp, c.liquido, dias]);
  }
  await client.query(`update bordero set dt_movimentacao=$2::date where id=$1`, [id, dtMov]);
  const rec = (await client.query(
    `update baixa_titulo set dt_baixa=$2::date where origem='recompra' and estornado=false and bordero_id=$1 returning titulo_id`, [id, dtMov])).rows;
  for (const tid of new Set(rec.map(r => String(r.titulo_id)))) await recalcTituloBaixas(client, tid);
  await recalcBordero(id, client.query.bind(client));
}

// POST /borderos/:id/efetivar {titulo_ids?, dt_movimentacao?, levar_vinculos?} -> transforma uma simulação salva em borderô real
//   titulo_ids: só estes viram borderô (o resto continua na simulação); vazio = todos.
//   dt_movimentacao: data do borderô (vazio = a data da simulação). levar_vinculos=false: recompra e pendências ficam na simulação.
router.post('/borderos/:id/efetivar', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('begin');
    const falha = async (st, error) => { await client.query('rollback'); return res.status(st).json({ error }); };
    const b = (await client.query(`select *, dt_movimentacao::text as dt_mov from bordero where id=$1 for update`, [id])).rows[0];
    if (!b) return await falha(404, 'Borderô não encontrado');
    if (!b.simulacao) return await falha(409, 'Este borderô já está efetivado.');
    const ativos = (await client.query(
      `select id, sacado_id, numero_doc, dt_vencimento::text as venc from titulo where bordero_id=$1 and coalesce(situacao,'')<>'C' order by id`, [id])).rows;
    let tsSim = ativos;
    if (req.body.titulo_ids !== undefined) {
      const pedidos = new Set((Array.isArray(req.body.titulo_ids) ? req.body.titulo_ids : []).map(String));
      tsSim = ativos.filter(t => pedidos.has(String(t.id)));
      if (!pedidos.size) return await falha(400, 'Marque ao menos um título para virar borderô.');
      if (tsSim.length !== pedidos.size) return await falha(409, 'A simulação mudou desde que foi aberta. Abra de novo e marque os títulos.');
    }
    const restantes = ativos.filter(t => !tsSim.includes(t));
    const dtMov = req.body.dt_movimentacao ? String(req.body.dt_movimentacao).slice(0, 10) : null;
    if (dtMov) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dtMov)) return await falha(400, 'Data do borderô inválida');
      const vencido = tsSim.find(t => !t.venc || t.venc < dtMov);
      if (vencido) return await falha(400, 'O título ' + (vencido.numero_doc || vencido.id) + ' vence antes da data do borderô.');
    }
    if (!permiteDup(req)) {
      const msgs = [];
      for (const t of tsSim) {
        const dup = await tituloDuplicado(client, { cedenteId: b.cedente_id, sacadoId: t.sacado_id, numero: t.numero_doc });
        if (dup) msgs.push(msgDuplicado(String(t.numero_doc).trim(), dup));
      }
      if (msgs.length) { await client.query('rollback'); return respDup(res, msgs); }
    }
    const bId = restantes.length ? await separarTitulosDaSimulacao(client, b, tsSim, restantes, req.body.levar_vinculos !== false) : id;
    if (dtMov) await aplicarDataNaSimulacao(client, b, bId, dtMov);
    else await recalcBordero(bId, client.query.bind(client));

    const net = Number((await client.query(`select coalesce(valor_liquido,0)-coalesce(valor_recompra,0)-coalesce(valor_pendencias,0) as net from bordero where id=$1`, [bId])).rows[0].net);
    // com títulos ainda na simulação, não deixa o borderô nascer devendo (a diferença se perderia)
    if (restantes.length && net < -0.005) return await falha(400, 'A recompra e as pendências passam do líquido dos títulos marcados. Marque mais títulos ou deixe a recompra na simulação.');
    const numero = Number((await client.query(`select coalesce(max(numero),0)+1 as n from bordero where empresa_id=$1`, [b.empresa_id])).rows[0].n);
    await client.query(`update bordero set simulacao=false, numero=$2 where id=$1`, [bId, numero]);
    await client.query(`update pendencia set obs_resolucao=$2 where bordero_abatimento_id=$1 and obs_resolucao like 'Abatida na simulação%'`,
      [bId, 'Abatida no borderô ' + numero]);
    await pagarAutomatico(bId, client.query.bind(client)); // igual ao borderô novo
    await client.query('commit');
    res.json({ ok: true, bordero_id: bId, numero, titulos: tsSim.length, restantes: restantes.length, simulacao_id: restantes.length ? id : null });
    arqBord.sincronizaDepois(bId); // arquivos que esperavam na simulação vão agora para a pasta do borderô
  } catch (err) {
    try { await client.query('rollback'); } catch (e) {}
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// ----- Arquivos lidos no lançamento (foto/PDF/XML) -> Google Drive, pasta do nº do borderô -----
// POST /borderos/:id/arquivos (corpo = bytes do arquivo; nome em X-Nome-Arquivo, codificado)
router.post('/borderos/:id/arquivos', exigeLogin, exigeDiretoria,
  express.raw({ type: () => true, limit: '25mb' }),
  async (req, res) => {
    try {
      const id = Number(req.params.id);
      const b = (await query(`select id, simulacao from bordero where id=$1`, [id])).rows[0];
      if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
      const buf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!buf.length) return res.status(400).json({ error: 'Arquivo vazio' });
      let nome = 'arquivo';
      try { nome = decodeURIComponent(String(req.get('X-Nome-Arquivo') || 'arquivo')); } catch (e) {}
      nome = nome.replace(/[\\/]+/g, ' ').slice(0, 200) || 'arquivo';
      const mime = String(req.get('Content-Type') || 'application/octet-stream').split(';')[0];
      // de quais títulos/sacados este arquivo veio (para o aviso de cessão anexar a NF certa)
      const lista = (h) => { try { const v = JSON.parse(decodeURIComponent(String(req.get(h) || ''))); return Array.isArray(v) ? v : null; } catch (e) { return null; } };
      const docs = (lista('X-Docs') || []).map(x => String(x).trim()).filter(Boolean).slice(0, 200);
      const sacIds = (lista('X-Sacados') || []).map(Number).filter(Boolean).slice(0, 200);
      const r = (await query(`insert into bordero_arquivo(bordero_id,nome,mime,tamanho,conteudo,docs,sacado_ids) values ($1,$2,$3,$4,$5,$6,$7) returning id`,
        [id, nome, mime, buf.length, buf, docs.length ? docs : null, sacIds.length ? sacIds : null])).rows[0];
      res.json({ ok: true, id: r.id, aguardando: !!b.simulacao });
      if (!b.simulacao) arqBord.sincronizaDepois(id);
    } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
  });
// GET /borderos/:id/arquivos -> lista os arquivos e o link da pasta no Drive
router.get('/borderos/:id/arquivos', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(`select simulacao, drive_pasta_id from bordero where id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const arquivos = (await query(
      `select id, nome, mime, tamanho, drive_link, enviado_em, erro, criado_em from bordero_arquivo where bordero_id=$1 order by id`, [id])).rows;
    res.json({ simulacao: !!b.simulacao, pasta_link: b.drive_pasta_id ? 'https://drive.google.com/drive/folders/' + b.drive_pasta_id : null, arquivos });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
// GET /borderos/:id/arquivos/:arq/baixar -> o arquivo (do banco ou do Drive), para mandar pelo WhatsApp
router.get('/borderos/:id/arquivos/:arq/baixar', exigeLogin, async (req, res) => {
  try {
    const a = (await query(`select id, nome, mime, conteudo, drive_id from bordero_arquivo where bordero_id=$1 and id=$2`,
      [Number(req.params.id), Number(req.params.arq)])).rows[0];
    if (!a) return res.status(404).json({ error: 'Arquivo não encontrado' });
    let bytes;
    try { bytes = await bytesDoArquivo(a); } catch (e) { return res.status(502).json({ error: e.message }); }
    res.setHeader('Content-Type', a.mime || 'application/octet-stream');
    res.setHeader('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(nomeArquivo(a.nome)));
    res.send(bytes);
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/arquivos/enviar -> tenta de novo enviar ao Drive o que ficou pendente
router.post('/borderos/:id/arquivos/enviar', exigeLogin, async (req, res) => {
  try { res.json(await arqBord.sincroniza(Number(req.params.id))); }
  catch (err) { res.status(400).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/excluir -> exclui simulação (apaga) ou cancela borderô real; estorna recompra/pendências
router.post('/borderos/:id/excluir', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('begin');
    const b = (await client.query(`select * from bordero where id=$1 for update`, [id])).rows[0];
    if (!b) { await client.query('rollback'); return res.status(404).json({ error: 'Borderô não encontrado' }); }
    if (!b.simulacao && b.situacao === 'C') { await client.query('rollback'); return res.status(409).json({ error: 'Este borderô já está cancelado.' }); }
    // estorna recompra + pendências para a origem
    await estornarVinculos(id, client.query.bind(client));
    if (b.simulacao) {
      // simulação some por completo
      await client.query(`delete from titulo where bordero_id=$1`, [id]);
      await client.query(`delete from bordero where id=$1`, [id]);
    } else {
      // borderô real: cancela o borderô e seus títulos (preserva histórico)
      await client.query(`update titulo set situacao='C' where bordero_id=$1 and situacao<>'C'`, [id]);
      // o pagamento automático sai junto (senão o cancelado apareceria como pago na integração contábil)
      await client.query(
        `update bordero set situacao='C', pago=false, dt_pagamento=null, valor_pago=null, forma_pagamento=null
          where id=$1 and forma_pagamento like 'Baixa automática%'`, [id]);
      await client.query(`update bordero set situacao='C' where id=$1`, [id]);
    }
    await client.query('commit');
    res.json({ ok: true, excluido: !!b.simulacao, cancelado: !b.simulacao });
  } catch (err) {
    try { await client.query('rollback'); } catch (e) {}
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// ===== MODO ALTERAR (como na Cuper: borderô pronto permanece editável) =====

// Recalcula os totais do borderô a partir dos títulos não cancelados. Só ao gravar, alterar ou cancelar:
// prorrogação, baixa, recompra e estorno NÃO mudam o borderô (regra do Leo, 24/12/2026).
async function recalcBordero(borderoId, exec) {
  const run = exec || query;
  await run(
    `update bordero b set
        valor_titulos  = coalesce(t.vt,0),
        valor_f_compra = coalesce(t.vf,0),
        valor_comissao = coalesce(t.vc,0),
        valor_iof      = coalesce(t.vi,0),
        valor_despesa  = coalesce(t.vd,0),
        valor_liquido  = coalesce(t.vl,0)
       from (
         select bordero_id,
                sum(valor_titulo)    as vt, sum(valor_f_compra) as vf,
                sum(valor_comissao)  as vc, sum(valor_iof)      as vi,
                sum(valor_despesa)   as vd, sum(valor_liquido)  as vl
           from titulo where bordero_id = $1 and situacao <> 'C'
          group by bordero_id
       ) t
      where b.id = $1 and t.bordero_id = b.id`, [borderoId]
  );
  // se não sobrou nenhum título não-cancelado, zera os totais
  await run(
    `update bordero set valor_titulos=0,valor_f_compra=0,valor_comissao=0,valor_iof=0,valor_despesa=0,valor_liquido=0
      where id=$1 and not exists (select 1 from titulo where bordero_id=$1 and situacao<>'C')`, [borderoId]
  );
}

// Pagamento ao cedente AUTOMÁTICO (pedido do Leo, 24/12/2026): o borderô confirmado já fica como pago,
// na data do borderô, pelo líquido menos recompra e pendências (a integração contábil lê estes campos).
// A forma começa com "Baixa automática" de propósito: é o que deixa o borderô continuar alterável
// (só pagamento registrado à mão trava a alteração).
async function pagarAutomatico(borderoId, exec) {
  await exec(
    `update bordero b set pago=true, dt_pagamento=b.dt_movimentacao, valor_pago=greatest(n.net,0),
        forma_pagamento=case when n.net <= 0.005 then 'Baixa automática (líquido zero)' else 'Baixa automática (confirmação do borderô)' end
       from (select id, round(coalesce(valor_liquido,0)-coalesce(valor_recompra,0)-coalesce(valor_pendencias,0),2) as net
               from bordero where id=$1) n
      where b.id=n.id and b.simulacao is not true`, [borderoId]);
}
// Correção no borderô (taxa, data, título): o pagamento automático acompanha o novo líquido.
// Pagamento registrado à mão ou estornado fica como está. NÃO usar em prorrogação/baixa: ali o cedente já recebeu.
async function atualizaPagAutomatico(borderoId, exec) {
  const run = exec || query;
  const r = (await run(`select 1 from bordero where id=$1 and pago and forma_pagamento like 'Baixa automática%'`, [borderoId])).rows[0];
  if (r) await pagarAutomatico(borderoId, run);
}

// PATCH /borderos/:id/empresa  -> transfere o borderô Negocial<->NF
// Ação sensível: exige login e confirmação da senha do próprio usuário.
router.patch('/borderos/:id/empresa', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const emp = Number(req.body.empresa_id);
    if (![1, 2].includes(emp)) return res.status(400).json({ error: 'empresa_id deve ser 1 (Negocial) ou 2 (NF)' });
    const u = (await query('select senha_hash, senha_salt from usuario where id=$1', [req.user.id])).rows[0];
    if (!u || !verificaSenha(String(req.body.senha || ''), u.senha_hash, u.senha_salt)) {
      return res.status(403).json({ error: 'Senha incorreta — transferência não autorizada' });
    }
    // Renumera: o borderô recebe o próximo nº da sequência da empresa de destino (pedido do Leo, 10/12).
    // Simulação continua sem número (só ganha ao ser efetivada). O nº antigo fica registrado na observação.
    const client = await pool.connect();
    let r;
    try {
      await client.query('begin');
      const b = (await client.query(`select id, numero, empresa_id, simulacao from bordero where id=$1 for update`, [id])).rows[0];
      if (!b) { await client.query('rollback'); return res.status(404).json({ error: 'Borderô não encontrado' }); }
      if (Number(b.empresa_id) === emp) { await client.query('rollback'); return res.status(409).json({ error: 'O borderô já está nessa empresa' }); }
      await client.query(`select pg_advisory_xact_lock(7340, $1)`, [emp]); // evita dois borderôs com o mesmo nº no destino
      const nomes = { 1: 'Negocial', 2: 'NF' };
      let numero = null;
      if (!b.simulacao) {
        numero = Number((await client.query(`select coalesce(max(numero),0)+1 as n from bordero where empresa_id=$1`, [emp])).rows[0].n);
      }
      const nota = '[transferido da ' + (nomes[b.empresa_id] || b.empresa_id) + (b.numero ? ' nº ' + b.numero : '') +
        ' para ' + nomes[emp] + (numero ? ' nº ' + numero : '') + ' em ';
      r = (await client.query(
        `update bordero set empresa_id=$1::smallint, numero=$3,
           observacao = trim(coalesce(observacao,'') || ' ' || $4 || to_char(now(),'DD/MM/YYYY') || ']')
          where id=$2 returning id, empresa_id, numero`, [emp, id, numero, nota]
      )).rows[0];
      await client.query('commit');
      r.numero_anterior = b.numero;
    } catch (e) {
      try { await client.query('rollback'); } catch (e2) {}
      throw e;
    } finally { client.release(); }
    arqBord.realocaPastaDepois(id); // pasta do Drive vai para Borderôs > <empresa nova> com o nº novo
    res.json({ ok: true, bordero: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /borderos/:id/faturar -> baixa a taxa / registra a NF emitida
router.patch('/borderos/:id/faturar', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const nf = req.body.nota_fiscal != null ? String(req.body.nota_fiscal).trim() : null;
    const dt = req.body.dt_faturamento || null;
    const r = (await query(
      `update bordero set nota_fiscal=$1, dt_faturamento=coalesce($2::date, dt_faturamento, current_date), pago=true
        where id=$3 returning id, nota_fiscal, dt_faturamento`, [nf, dt, id]
    )).rows[0];
    if (!r) return res.status(404).json({ error: 'Borderô não encontrado' });
    res.json({ ok: true, bordero: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /nf-lote?de=&ate= -> operações (borderôs) da NEGOCIAL no período, para emissão de NF.
// A NF é por operação; só a Negocial emite NF. Traz cliente e as taxas descontadas no borderô.
router.get('/nf-lote', exigeLogin, async (req, res) => {
  try {
    const de = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : null;
    const ate = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : null;
    const p = []; const where = ['coalesce(b.simulacao,false)=false', 'b.empresa_id=1'];
    if (de) { p.push(de); where.push(`b.dt_movimentacao >= $${p.length}::date`); }
    if (ate) { p.push(ate); where.push(`b.dt_movimentacao <= $${p.length}::date`); }
    const rows = (await query(
      `select b.id, b.numero, b.dt_movimentacao::text as dt_movimentacao,
              p.nome as cliente, p.cpf_cnpj as cliente_doc,
              coalesce(b.valor_titulos,0) as valor_titulos,
              coalesce(b.valor_liquido,0) as valor_liquido,
              coalesce(b.valor_titulos,0)-coalesce(b.valor_liquido,0) as desconto,
              coalesce(b.perc_desagio,0) as perc_desagio,
              coalesce(b.perc_comissao,0) as perc_comissao,
              coalesce(b.perc_iof,0) as perc_iof,
              coalesce(b.valor_f_compra,0) as desagio_rs,
              coalesce(b.valor_comissao,0) as advalorem_rs,
              coalesce(b.valor_despesa,0) as despesa_rs,
              coalesce(b.valor_iof,0) as iof_rs,
              b.nota_fiscal,
              (select count(*) from titulo t where t.bordero_id=b.id) as qtd_titulos
         from bordero b
         left join pessoa p on p.id=b.cedente_id
        where ${where.join(' and ')}
        order by b.dt_movimentacao asc nulls last, b.id asc
        limit 2000`, p)).rows;
    res.json({ operacoes: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/cancelar -> cancela um título e recalcula o borderô
router.post('/titulos/:id/cancelar', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(`update titulo set situacao='C' where id=$1 returning bordero_id`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    await recalcBordero(t.bordero_id);
    await atualizaPagAutomatico(t.bordero_id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/situacao {situacao} -> muda a situação manualmente (N/P/C/I).
// 'B' (baixado) é feito pela Baixa/liquidação; aqui não, para não perder dt/valor de baixa.
router.post('/titulos/:id/situacao', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const s = String(req.body.situacao || '');
    if (!['N', 'P', 'C', 'I'].includes(s)) return res.status(400).json({ error: 'Situação inválida (use a Baixa para liquidar)' });
    const antes = (await query(`select situacao from titulo where id=$1`, [id])).rows[0];
    if (!antes) return res.status(404).json({ error: 'Título não encontrado' });
    const t = (await query(`update titulo set situacao=$1 where id=$2 returning bordero_id`, [s, id])).rows[0];
    // só cancelar (ou descancelar) um título muda os totais do borderô
    if (s !== antes.situacao && (s === 'C' || antes.situacao === 'C')) {
      await recalcBordero(t.bordero_id);
      await atualizaPagAutomatico(t.bordero_id);
    }
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

// recomputa o título a partir das baixas não estornadas
async function recalcTituloBaixas(cli, id) {
  const t = (await cli.query(`select valor_titulo, situacao, sit_ant_baixa from titulo where id=$1`, [id])).rows[0];
  const ag = (await cli.query(
    `select coalesce(sum(valor),0) as recebido, coalesce(sum(principal),0) as principal,
            coalesce(sum(juros),0) + coalesce(sum(tarifa),0) as juros, coalesce(sum(multa),0) as multa,
            max(dt_baixa)::text as ult, count(*)::int as n, max(pagante) as pagante
       from baixa_titulo where titulo_id=$1 and estornado=false`, [id])).rows[0];
  const n = Number(ag.n) || 0;
  if (n === 0) {
    await cli.query(
      `update titulo set situacao=coalesce(sit_ant_baixa, case when situacao='B' then 'N' else situacao end),
         dt_baixa=null, valor_baixa=null, juros_boleto=0, multa_boleto=0, baixa_pagante=null,
         saldo_devedor=valor_titulo, sit_ant_baixa=null, cobranca_retorno=false where id=$1`, [id]);
    return { saldo: Number(t.valor_titulo), situacao: t.sit_ant_baixa || 'N', quitado: false };
  }
  const saldo = Math.max(0, r2(Number(t.valor_titulo) - Number(ag.principal)));
  const quitado = saldo <= 0.005;
  const sitAnt = t.sit_ant_baixa || (['N', 'P'].includes(t.situacao) ? t.situacao : 'N');
  if (quitado) {
    await cli.query(
      `update titulo set situacao='B', sit_ant_baixa=$2, dt_baixa=$3::date, valor_baixa=$4,
         juros_boleto=$5, multa_boleto=$6, baixa_pagante=$7, saldo_devedor=0 where id=$1`,
      [id, sitAnt, ag.ult, r2(ag.recebido), r2(ag.juros), r2(ag.multa), ag.pagante || 'sacado']);
  } else {
    await cli.query(
      `update titulo set situacao=$2, sit_ant_baixa=null, dt_baixa=$3::date, valor_baixa=$4,
         juros_boleto=$5, multa_boleto=$6, baixa_pagante=$7, saldo_devedor=$8 where id=$1`,
      [id, sitAnt, ag.ult, r2(ag.recebido), r2(ag.juros), r2(ag.multa), ag.pagante || 'sacado', saldo]);
  }
  return { saldo, situacao: quitado ? 'B' : sitAnt, quitado };
}

// POST /titulos/:id/baixar {dt_baixa, valor_baixa, juros, multa, pagante} -> liquida (total ou parcial)
router.post('/titulos/:id/baixar', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(
      `select t.bordero_id, t.situacao, t.valor_titulo, coalesce(t.saldo_devedor,t.valor_titulo) as saldo,
              t.sacado_id, t.numero_doc, b.cedente_id, b.empresa_id
         from titulo t left join bordero b on b.id=t.bordero_id where t.id=$1`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    if (!['N', 'P'].includes(t.situacao)) return res.status(409).json({ error: 'Só dá para liquidar título em carteira ou prorrogado' });
    const dt = req.body.dt_baixa && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dt_baixa) ? req.body.dt_baixa : null;
    const juros = Math.max(0, Number(req.body.juros) || 0);
    const multa = Math.max(0, Number(req.body.multa) || 0);
    const tarifa = Math.max(0, r2(Number(req.body.tarifa) || 0));
    const saldo = Number(t.saldo);
    // deságio concedido: desconto que abate o saldo sem ser recebido (diminui a receita no Financeiro/Cedente)
    const desagio = Math.min(saldo, Math.max(0, r2(Number(req.body.desagio) || 0)));
    // juros pendentes de baixa de juros anterior: somam ao esperado e são pagos antes do principal
    const jpend = await jurosPendentes(query, id);
    const recebido = req.body.valor_baixa != null && req.body.valor_baixa !== ''
      ? Math.max(0, Number(req.body.valor_baixa)) : r2(saldo + juros + multa + tarifa + jpend - desagio);
    let jpendPago = Math.min(jpend, Math.max(0, r2(recebido - juros - multa - tarifa)));
    // parte que abate o saldo (não deixa passar do saldo); o deságio também abate
    let principal = r2(recebido - juros - multa - tarifa - jpendPago + desagio);
    if (principal < 0) principal = 0;
    if (principal > saldo) principal = saldo;
    if (recebido <= 0 && !(desagio > 0)) return res.status(400).json({ error: 'Informe um valor a receber' });
    // "Gerar pendência da diferença": o que faltou vira pendência (Dívida) do cedente e o título quita inteiro
    const difPend = r2(saldo + juros + multa + tarifa + jpend - desagio - recebido);
    const gerarPend = !!req.body.gerar_pendencia && difPend > 0.005;
    if (gerarPend && (!t.cedente_id || !t.empresa_id)) return res.status(409).json({ error: 'Título sem borderô/cedente: não dá para gerar pendência' });
    if (gerarPend) { principal = saldo; jpendPago = jpend; }
    const novoSaldo = r2(saldo - principal);
    const total = novoSaldo <= 0.005;
    const pagante = req.body.pagante === 'cedente' ? 'cedente' : 'sacado';
    const cli = await pool.connect();
    try {
      await cli.query('begin');
      const bx = (await cli.query(
        `insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, multa, principal, pagante, tipo, origem, criado_por, tarifa, jpend_pago, desagio)
         values ($1, coalesce($2::date,current_date), $3,$4,$5,$6,$7,$8,'baixa',$9,$10,$11,$12) returning id, dt_baixa::text as dt`,
        [id, dt, recebido, r2(juros + jpendPago), multa, principal, pagante, total ? 'total' : 'parcial', (req.user && req.user.nome) || null, tarifa, jpendPago, desagio])).rows[0];
      let pendenciaId = null;
      if (gerarPend) {
        const motivo = String(req.body.motivo_pendencia || '').trim().toUpperCase()
          || ('DIFERENÇA NA LIQUIDAÇÃO DO TÍTULO ' + (t.numero_doc || id));
        pendenciaId = (await cli.query(
          `insert into pendencia (empresa_id, cedente_id, sacado_id, bordero_id, titulo_id, sentido, tipo, motivo, valor, criado_por, dt_vencimento, baixa_titulo_id)
           values ($1,$2,$3,$4,$5,'C','D',$6,$7,$8,$9::date,$10) returning id`,
          [t.empresa_id, t.cedente_id, t.sacado_id || null, t.bordero_id, id, motivo, difPend,
           (req.user && req.user.id) || null, bx.dt, bx.id])).rows[0].id;
      }
      const st = await recalcTituloBaixas(cli, id);
      await cli.query('commit');
      // instrução de baixa (02) ao banco só quando o título é totalmente quitado
      if (total) await criarInstrucao(query, { titulo_id: id, ocorrencia: '02', origem: 'baixa', obs: 'Baixa manual', criado_por: req.user && req.user.nome });
      res.json({ ok: true, baixa_id: bx.id, parcial: !total, saldo: st.saldo, quitado: total, pendencia_id: pendenciaId, pendencia_valor: gerarPend ? difPend : 0 });
    } catch (e) { await cli.query('rollback'); throw e; } finally { cli.release(); }
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/baixa-juros {dt_baixa, juros, multa, tarifa, valor_baixa, pagante}
// Baixa de juros (pedido do Leo, 07/12/2026): o valor recebido abate só os juros (e multa/tarifa, se houver);
// o principal continua em aberto e os juros voltam a contar a partir desta data.
// O que faltou dos juros (juros do período + pendentes anteriores − pago) fica pendente no título.
router.post('/titulos/:id/baixa-juros', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(`select bordero_id, situacao from titulo where id=$1`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    if (!['N', 'P'].includes(t.situacao)) return res.status(409).json({ error: 'Só dá para baixar juros de título em carteira ou prorrogado' });
    const dt = req.body.dt_baixa && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dt_baixa) ? req.body.dt_baixa : null;
    const ult = (await query(`select max(dt_baixa)::text as d from baixa_titulo where titulo_id=$1 and estornado=false`, [id])).rows[0].d;
    if (dt && ult && dt < ult) return res.status(400).json({ error: 'A data não pode ser anterior à última baixa (' + ult.split('-').reverse().join('/') + ')' });
    const juros = Math.max(0, r2(req.body.juros));
    const multa = Math.max(0, r2(req.body.multa));
    const tarifa = Math.max(0, r2(req.body.tarifa));
    const recebido = Math.max(0, r2(req.body.valor_baixa));
    if (recebido <= 0) return res.status(400).json({ error: 'Informe o valor recebido' });
    const jpend = await jurosPendentes(query, id);
    const devido = r2(juros + jpend);
    const pagoJuros = r2(recebido - multa - tarifa);
    if (pagoJuros < 0) return res.status(400).json({ error: 'O valor recebido não cobre a multa e a tarifa' });
    if (pagoJuros > devido + 0.005) {
      return res.status(400).json({ error: 'O valor recebido passa dos juros (R$ ' + devido.toFixed(2).replace('.', ',') + '). Para abater o título use Liquidar.' });
    }
    const resta = Math.max(0, r2(devido - pagoJuros));
    const pagante = req.body.pagante === 'cedente' ? 'cedente' : 'sacado';
    const cli = await pool.connect();
    try {
      await cli.query('begin');
      const bx = (await cli.query(
        `insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, multa, principal, pagante, tipo, origem, criado_por, tarifa, jpend_pago, jpend_gerado)
         values ($1, coalesce($2::date,current_date), $3,$4,$5,0,$6,'juros','juros',$7,$8,$9,$10) returning id`,
        [id, dt, recebido, pagoJuros, multa, pagante, (req.user && req.user.nome) || null, tarifa, jpend, resta])).rows[0];
      const st = await recalcTituloBaixas(cli, id);
      await cli.query('commit');
      res.json({ ok: true, baixa_id: bx.id, juros_pagos: pagoJuros, juros_pendentes: resta, saldo: st.saldo });
    } catch (e) { await cli.query('rollback'); throw e; } finally { cli.release(); }
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /titulos/:id/baixas -> histórico de pagamentos do título
router.get('/titulos/:id/baixas', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(`select valor_titulo, coalesce(saldo_devedor,valor_titulo) as saldo, situacao, ${JPEND_SQL('titulo')} as juros_pendentes from titulo where id=$1`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    const rows = (await query(
      `select id, dt_baixa::text as dt_baixa, valor, juros, multa, coalesce(tarifa,0) as tarifa, coalesce(desagio,0) as desagio, principal, pagante, tipo, origem, criado_por, estornado,
              coalesce(jpend_gerado,0) as jpend_gerado, coalesce(jpend_pago,0) as jpend_pago
         from baixa_titulo where titulo_id=$1 order by estornado, dt_baixa, id`, [id])).rows;
    res.json({ valor_titulo: t.valor_titulo, saldo_devedor: t.saldo, situacao: t.situacao, juros_pendentes: Number(t.juros_pendentes) || 0, baixas: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /alineas-cheque -> lista de alíneas de devolução de cheque (pop-up do estorno)
router.get('/alineas-cheque', async (req, res) => {
  try {
    const rows = (await query(`select codigo, status, descricao, situacao_cobranca from alinea_cheque where ativo order by ordem, codigo`)).rows;
    res.json({ alineas: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /titulos/:id/devolucoes -> histórico de devoluções do cheque
router.get('/titulos/:id/devolucoes', async (req, res) => {
  try {
    const rows = (await query(
      `select d.id, d.alinea, d.status, d.dt_devolucao::text as dt_devolucao, d.registrado_por, d.criado_em
         from cheque_devolucao d where d.titulo_id=$1 order by d.criado_em, d.id`, [Number(req.params.id)])).rows;
    res.json({ devolucoes: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/estornar-baixa {baixa_id?} -> estorna um pagamento (parcial) ou toda a baixa
router.post('/titulos/:id/estornar-baixa', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(`select bordero_id, tipo_doc_id from titulo where id=$1`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    const baixaId = req.body.baixa_id ? Number(req.body.baixa_id) : null;
    const quem = (req.user && req.user.nome) || null;
    const cli = await pool.connect();
    try {
      await cli.query('begin');
      let afetou;
      if (baixaId) {
        // baixa de juros com pagamento depois dela (que pode ter quitado os juros pendentes): estorna o mais novo primeiro
        const depois = (await cli.query(
          `select 1 from baixa_titulo b where b.titulo_id=$2 and b.estornado=false and b.id<>$1
              and exists (select 1 from baixa_titulo j where j.id=$1 and j.origem='juros' and (b.dt_baixa > j.dt_baixa or (b.dt_baixa = j.dt_baixa and b.id > j.id)))
            limit 1`, [baixaId, id])).rows[0];
        if (depois) { await cli.query('rollback'); return res.status(409).json({ error: 'Há pagamento lançado depois desta baixa de juros. Estorne primeiro o pagamento mais recente.' }); }
        afetou = (await cli.query(`update baixa_titulo set estornado=true, estornado_em=now(), estornado_por=$3
                                   where id=$1 and titulo_id=$2 and estornado=false`, [baixaId, id, quem])).rowCount;
        if (!afetou) { await cli.query('rollback'); return res.status(409).json({ error: 'Pagamento não encontrado ou já estornado' }); }
      } else {
        afetou = (await cli.query(`update baixa_titulo set estornado=true, estornado_em=now(), estornado_por=$2
                                   where titulo_id=$1 and estornado=false`, [id, quem])).rowCount;
        if (!afetou) { await cli.query('rollback'); return res.status(409).json({ error: 'Este título não tem baixa para estornar' }); }
      }
      // pendência gerada pela diferença dessa(s) baixa(s): some junto, se ainda estiver aberta e não abatida em borderô
      await cli.query('savepoint sp_pend');
      try {
        await cli.query(
          `delete from pendencia where baixa_titulo_id in (select id from baixa_titulo where titulo_id=$1 and estornado=true)
              and status='A' and bordero_abatimento_id is null`, [id]);
      } catch (e) { await cli.query('rollback to savepoint sp_pend'); } // já teve recebimento: fica a pendência
      const st = await recalcTituloBaixas(cli, id);
      // cheque devolvido: com alínea, o título passa para a situação da alínea e guarda a alínea (Leo, 11/12).
      // Sem alínea, o status do título fica como está.
      let devolucao = null;
      const alinea = Number(req.body.alinea);
      if (Number(t.tipo_doc_id) === 1 && req.body.alinea != null && req.body.alinea !== '' && Number.isInteger(alinea)) { // só cheque
        const al = (await cli.query(
          `select a.codigo, a.status, sc.id as sc_id, sc.nome as sc_nome
             from alinea_cheque a left join situacao_cobranca sc on sc.nome = a.situacao_cobranca
            where a.codigo=$1 and a.ativo`, [alinea])).rows[0];
        if (!al) { await cli.query('rollback'); return res.status(400).json({ error: 'Alínea ' + alinea + ' não encontrada' }); }
        const dtDev = /^\d{4}-\d{2}-\d{2}$/.test(String(req.body.dt_devolucao || '')) ? req.body.dt_devolucao : null;
        const ant = (await cli.query('select situacao_cobranca_id from titulo where id=$1', [id])).rows[0];
        await cli.query(
          `insert into cheque_devolucao (titulo_id, alinea, status, situacao_cobranca_ant, dt_devolucao, registrado_por)
           values ($1,$2,$3,$4,coalesce($5::date,current_date),$6)`,
          [id, al.codigo, al.status, ant ? ant.situacao_cobranca_id : null, dtDev, quem]);
        await cli.query(
          `update titulo set alinea_devolucao=$2, dt_devolucao=coalesce($3::date,current_date),
                  situacao_cobranca_id=coalesce($4, situacao_cobranca_id) where id=$1`,
          [id, al.codigo, dtDev, al.sc_id]);
        devolucao = { alinea: al.codigo, status: al.status, situacao_cobranca: al.sc_nome };
      }
      await cli.query('commit');
      // se voltou a ficar em aberto, cancela instrução de baixa (02) ainda pendente
      if (!st.quitado) await query(`update instrucao_bancaria set status='C' where titulo_id=$1 and ocorrencia='02' and status='P'`, [id]);
      res.json({ ok: true, saldo: st.saldo, quitado: st.quitado, devolucao });
    } catch (e) { await cli.query('rollback'); throw e; } finally { cli.release(); }
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /titulos/:id/comprovante[?baixa_id=] -> dados do recibo (total ou de um pagamento parcial)
router.get('/titulos/:id/comprovante', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const baixaId = req.query.baixa_id ? Number(req.query.baixa_id) : null;
    const r = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento,
              t.situacao, coalesce(t.saldo_devedor,0) as saldo_devedor,
              td.descricao as tipo_doc, b.numero as bordero_numero,
              e.razao_social, e.nome_fantasia, e.cnpj, e.oficial,
              c.nome as cedente, c.cpf_cnpj as cedente_doc,
              s.nome as sacado, s.cpf_cnpj as sacado_doc
         from titulo t
         join bordero b on b.id=t.bordero_id
         join empresa e on e.id=b.empresa_id
         left join pessoa c on c.id=b.cedente_id
         left join pessoa s on s.id=t.sacado_id
         left join tipo_documento td on td.id=t.tipo_doc_id
        where t.id=$1`, [id])).rows[0];
    if (!r) return res.status(404).json({ error: 'Título não encontrado' });
    // pega o pagamento (específico, ou o último não estornado)
    let bx = (await query(
      `select id, dt_baixa::text as dt_baixa, valor, juros, multa, coalesce(tarifa,0) as tarifa, coalesce(desagio,0) as desagio, principal, tipo, coalesce(origem,'baixa') as origem, coalesce(jpend_gerado,0) as jpend_gerado, coalesce(pagante,'sacado') as pagante
         from baixa_titulo where titulo_id=$1 and estornado=false ${baixaId ? 'and id=$2' : ''}
         order by dt_baixa desc, id desc limit 1`, baixaId ? [id, baixaId] : [id])).rows[0];
    if (!bx && !baixaId && r.situacao === 'B') {
      // título baixado sem registro de pagamento (ex.: vindo da Cuper): usa os dados gravados no próprio título
      bx = (await query(
        `select null as id, dt_baixa::text as dt_baixa, coalesce(nullif(valor_baixa,0), valor_titulo) as valor,
                coalesce(juros_boleto,0) as juros, coalesce(multa_boleto,0) as multa, 'total' as tipo,
                coalesce(baixa_pagante,'sacado') as pagante
           from titulo where id=$1 and dt_baixa is not null`, [id])).rows[0];
    }
    if (!bx) return res.status(409).json({ error: 'O título ainda não foi baixado' });
    const parcial = bx.tipo === 'parcial';
    const baixaJuros = bx.origem === 'juros' || bx.tipo === 'juros';
    // juros pendentes do título agora (o que sobrou depois desta baixa de juros)
    const jpendAgora = baixaJuros ? await jurosPendentes(query, id) : 0;
    res.json({ comprovante: {
      baixa_juros: baixaJuros, juros_pendentes: jpendAgora,
      ...r, dt_baixa: bx.dt_baixa, valor_baixa: bx.valor, juros: bx.juros, multa: bx.multa, tarifa: bx.tarifa || 0, desagio: Number(bx.desagio) || 0,
      pagante: bx.pagante, parcial, saldo_devedor: r.saldo_devedor
    } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /pendencias/:id/comprovante -> dados do comprovante de baixa de uma pendência resolvida
router.get('/pendencias/:id/comprovante', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = (await query(
      `select pe.id, pe.sentido, pe.motivo, pe.valor, pe.status, coalesce(pe.saldo, pe.valor) as saldo,
              pe.dt_criacao::text as dt_criacao, pe.dt_resolucao::text as dt_resolucao, pe.obs_resolucao,
              e.razao_social, e.nome_fantasia, e.cnpj, e.oficial,
              c.nome as cedente, c.cpf_cnpj as cedente_doc,
              s.nome as sacado, b.numero as bordero_numero,
              ba.numero as bordero_abatimento
         from pendencia pe
         left join empresa e on e.id=pe.empresa_id
         left join pessoa c on c.id=pe.cedente_id
         left join pessoa s on s.id=pe.sacado_id
         left join bordero b on b.id=pe.bordero_id
         left join bordero ba on ba.id=pe.bordero_abatimento_id
        where pe.id=$1`, [id])).rows[0];
    if (!r) return res.status(404).json({ error: 'Pendência não encontrada' });
    r.pagamentos = (await query(
      `select dt_pagamento::text as dt_pagamento, principal, juros, dias, taxa_juros, obs from pendencia_baixa
        where pendencia_id=$1 and not estornado order by dt_pagamento, id`, [id])).rows;
    if (r.status !== 'R' && !r.pagamentos.length) return res.status(409).json({ error: 'A pendência ainda não foi baixada/resolvida' });
    res.json({ comprovante: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /titulos/duplicado?cedente_id=&sacado_id=&numero=&exceto=  -> aviso na hora de digitar (Novo borderô / Alterar)
router.get('/titulos/duplicado', exigeLogin, async (req, res) => {
  try {
    const exceto = String(req.query.exceto || '').split(',').map(Number).filter(Boolean);
    const dup = await tituloDuplicado({ query }, { cedenteId: Number(req.query.cedente_id), sacadoId: Number(req.query.sacado_id), numero: req.query.numero, excetoIds: exceto });
    res.json({ duplicado: !!dup, titulo: dup, mensagem: dup ? msgDuplicado(String(req.query.numero || '').trim(), dup) : null });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// O que entra no cálculo do título (valor, vencimento, float) continua igual ao que está gravado?
function mesmoCalculo(t, vencAtual, valor, venc, floatD) {
  return r2(valor) === r2(t.valor_titulo)
    && String(venc || '').slice(0, 10) === String(vencAtual || '').slice(0, 10)
    && (Number(floatD) || 0) === (Number(t.float_dias) || 0);
}

// PATCH /titulos/:id -> altera QUALQUER campo digitado (sacado, tipo, valor, vencimento,
// float, nº doc) e recalcula com as taxas do borderô (como a Cuper ao editar)
router.patch('/titulos/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const t = (await query(
      `select t.*, b.cedente_id as b_cedente_id, b.simulacao as b_simulacao, b.dt_movimentacao::text as base_mov, b.perc_desagio, b.perc_comissao, b.perc_iof,
              coalesce(b.perc_iof_adicional,0.38) as perc_iof_adicional, t.dt_vencimento::text as venc_atual, t.dt_venc_original::text as venc_orig
         from titulo t join bordero b on b.id=t.bordero_id where t.id=$1`, [id]
    )).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });

    const numero = req.body.numero_doc != null ? String(req.body.numero_doc).trim() : t.numero_doc;
    const valor  = req.body.valor_titulo != null ? Number(req.body.valor_titulo) : Number(t.valor_titulo);
    const venc   = req.body.dt_vencimento || t.venc_atual || null;
    const sacado = req.body.sacado_id != null ? Number(req.body.sacado_id) : t.sacado_id;
    const tipoId = req.body.tipo_doc_id != null ? Number(req.body.tipo_doc_id) : t.tipo_doc_id;
    const floatD = req.body.float_dias != null ? Number(req.body.float_dias) : (Number(t.float_dias) || 0);

    if (numero && !t.b_simulacao && !permiteDup(req) && (numDocNorm(numero) !== numDocNorm(t.numero_doc) || Number(sacado) !== Number(t.sacado_id))) {
      const dup = await tituloDuplicado({ query }, { cedenteId: t.b_cedente_id, sacadoId: sacado, numero, excetoIds: [id] });
      if (dup) return respDup(res, [msgDuplicado(numero, dup)]);
    }
    // dias = (vencimento + float) prorrogado p/ dia útil, contado a partir da movimentação
    const base = t.base_mov || null;
    // o vencimento não pode ser anterior à data do borderô (como na Cuper)
    if (base && venc && String(venc).slice(0, 10) < String(base).slice(0, 10))
      return res.status(400).json({ error: 'O vencimento não pode ser anterior à data do borderô (' + String(base).slice(0, 10).split('-').reverse().join('/') + ').' });
    let dias = Number(t.qtd_dias) || 0;
    // título prorrogado: o prazo da operação é o do vencimento original
    if (base && venc) dias = diasEntre(base, vencEfetivo(t.venc_orig || venc, floatD));
    // corrigir só nº, sacado ou tipo não mexe no cálculo: o líquido gravado fica como está (pedido do Leo, 24/12/2026)
    if (mesmoCalculo(t, t.venc_atual, valor, venc, floatD)) {
      const r = (await query(
        `update titulo set numero_doc=$1, sacado_id=$2, tipo_doc_id=$3 where id=$4
          returning id, numero_doc, valor_titulo, dt_vencimento, qtd_dias, sacado_id, tipo_doc_id, float_dias,
                    valor_f_compra, valor_comissao, valor_iof, valor_liquido`, [numero, sacado, tipoId, id])).rows[0];
      return res.json({ ok: true, titulo: r });
    }
    const c = calcTitulo(valor, dias, t.perc_desagio, t.perc_comissao, pIofGravado(t.perc_iof), t.perc_iof_adicional, Number(t.valor_despesa) || 0);

    const r = (await query(
      `update titulo set numero_doc=$1, valor_titulo=$2, dt_vencimento=$3::date, qtd_dias=$4,
         sacado_id=$5, tipo_doc_id=$6, float_dias=$7,
         valor_f_compra=$8, valor_comissao=$9, valor_iof=$10, valor_liquido=$11
        where id=$12
        returning id, numero_doc, valor_titulo, dt_vencimento, qtd_dias, sacado_id, tipo_doc_id, float_dias,
                  valor_f_compra, valor_comissao, valor_iof, valor_liquido`,
      [numero, valor, venc, dias, sacado, tipoId, floatD, c.fator, c.adval, c.iofTotal, c.liquido, id]
    )).rows[0];
    await recalcBordero(t.bordero_id);
    await atualizaPagAutomatico(t.bordero_id);
    res.json({ ok: true, titulo: r });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /borderos/:id/vinculos -> recompra e pendências que este borderô aplicou (p/ refazer no Alterar)
router.get('/borderos/:id/vinculos', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(`select id, cedente_id, dt_movimentacao::text as dt_mov, coalesce(valor_recompra,0) as valor_recompra,
                                   coalesce(valor_recompra_juros,0) as valor_recompra_juros, dt_pagamento from bordero where id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const rec = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento, t.tipo_doc_id, td.descricao as tipo_doc,
              s.nome as sacado, bo.numero as bordero_numero, bo.empresa_id, e.nome_fantasia as empresa,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_atual,
              sum(bt.valor) as valor, sum(bt.rec_juros) - coalesce(sum(bt.jpend_pago),0) as juros, sum(bt.rec_tarifa) as taxa,
              bool_and(bt.rec_juros is null) as sem_det, coalesce(sum(bt.jpend_pago),0) as jpend,
              ${JPEND_SQL('t')} + coalesce(sum(bt.jpend_pago),0) as juros_pendentes,
              (select max(x.dt_baixa)::text from baixa_titulo x where x.titulo_id=t.id and x.estornado=false
                  and not (x.origem='recompra' and (x.bordero_id=$1 or x.bordero_id is null))) as ult_baixa_outra
         from baixa_titulo bt join titulo t on t.id=bt.titulo_id
         join bordero bo on bo.id=t.bordero_id join empresa e on e.id=bo.empresa_id
         left join pessoa s on s.id=t.sacado_id left join tipo_documento td on td.id=t.tipo_doc_id
        where bt.origem='recompra' and bt.estornado=false
          and (bt.bordero_id=$1 or (bt.bordero_id is null and t.recompra_bordero_id=$1))
        group by t.id, td.descricao, s.nome, bo.numero, bo.empresa_id, e.nome_fantasia
        order by t.dt_vencimento, t.id`, [id])).rows;
    // recompra antiga (sem encargos por título): reparte o total de encargos na proporção do valor
    const semDet = rec.filter(r => r.sem_det);
    if (semDet.length) {
      const totVal = semDet.reduce((a, r) => a + Number(r.valor), 0);
      const enc = Number(b.valor_recompra_juros) || 0;
      semDet.forEach(r => { r.juros = totVal > 0 ? Math.round(enc * Number(r.valor) / totVal * 100) / 100 : 0; r.taxa = 0; });
    }
    const pend = (await query(
      `select pe.id, pe.sentido, pe.motivo, coalesce(pe.valor_abatido, pe.valor) as valor, pe.empresa_id, e.nome_fantasia as empresa
         from pendencia pe left join empresa e on e.id=pe.empresa_id where pe.bordero_abatimento_id=$1 order by pe.id`, [id])).rows;
    res.json({ bordero: b, recompra: rec, pendencias: pend });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/vinculos {recompra_ids, recompra_valores, recompra_detalhe, pendencia_ids}
//   -> desfaz a recompra e as pendências que o borderô tinha e aplica a nova escolha (tudo ou nada)
router.post('/borderos/:id/vinculos', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('begin');
    const b = (await client.query(`select *, dt_movimentacao::text as dt_mov from bordero where id=$1 for update`, [id])).rows[0];
    if (!b) { await client.query('rollback'); return res.status(404).json({ error: 'Borderô não encontrado' }); }
    if (b.situacao === 'C') { await client.query('rollback'); return res.status(409).json({ error: 'Borderô excluído/cancelado' }); }
    if (b.dt_pagamento && !String(b.forma_pagamento || '').startsWith('Baixa automática')) {
      await client.query('rollback'); return res.status(409).json({ error: 'Este borderô já foi pago ao cedente. Estorne o pagamento antes de refazer a recompra.' });
    }
    await estornarVinculos(id, client.query.bind(client));
    const vinc = await aplicarVinculos(client, {
      bId: id, cedenteId: b.cedente_id, dtMov: b.dt_mov, simulacao: !!b.simulacao, numero: b.numero,
      recompraIds: req.body.recompra_ids, recVals: req.body.recompra_valores, recDet: req.body.recompra_detalhe,
      pendenciaIds: req.body.pendencia_ids, user: req.user });
    await recalcBordero(id, client.query.bind(client));
    // o pagamento automático acompanha a nova situação
    const net = Number((await client.query(`select coalesce(valor_liquido,0)-coalesce(valor_recompra,0)-coalesce(valor_pendencias,0) as net from bordero where id=$1`, [id])).rows[0].net);
    if (!b.simulacao && (net <= 0.005 || b.dt_pagamento)) await pagarAutomatico(id, client.query.bind(client));
    await client.query('commit');
    res.json({ ok: true, recompra: vinc.recompraComJuros, pendencias: vinc.pendNet, liquido_a_pagar: Math.round(net * 100) / 100 });
  } catch (err) {
    try { await client.query('rollback'); } catch (e) { /* fora da transação */ }
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// PUT /borderos/:id/completo -> grava o borderô/simulação alterado na MESMA tela do lançamento:
//   cabeçalho (cedente, data, tipo, taxas, despesa), títulos (id = existente; sem id = novo; ausente = sai),
//   recompra e pendências (desfaz o que havia e aplica a nova escolha). Tudo ou nada.
router.put('/borderos/:id/completo', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const cedenteId = Number(req.body.cedente_id);
    if (!cedenteId) return res.status(400).json({ error: 'Escolha o cedente' });
    const dtMov = String(req.body.dt_movimentacao || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dtMov)) return res.status(400).json({ error: 'Data do borderô inválida' });
    const tipoDocId = Number(req.body.tipo_doc_id) || null;
    if (!tipoDocId) return res.status(400).json({ error: 'Escolha o tipo de documento (não misture tipos no mesmo borderô)' });
    const pDes = Number(req.body.perc_desagio) || 0, pAdv = Number(req.body.perc_comissao) || 0;
    const pIof = req.body.perc_iof != null ? Number(req.body.perc_iof) : 1.88;
    const pIofAd = req.body.perc_iof_adicional != null ? Number(req.body.perc_iof_adicional) : 0.38;
    const despPad = Number(req.body.valor_despesa) || 0;
    const titulos = Array.isArray(req.body.titulos) ? req.body.titulos : [];
    if (!titulos.length) return res.status(400).json({ error: 'O borderô precisa de ao menos um título' });
    for (const t of titulos) {
      if (!(Number(t.valor_titulo) > 0)) return res.status(400).json({ error: 'Há título com valor inválido' });
      const venc = String(t.dt_vencimento || '').slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return res.status(400).json({ error: 'Há título sem vencimento válido' });
      if (venc < dtMov) return res.status(400).json({ error: 'Há título com vencimento anterior à data do borderô' });
      if (!Number(t.sacado_id)) return res.status(400).json({ error: 'Há título sem sacado' });
    }

    await client.query('begin');
    const b = (await client.query(`select * from bordero where id=$1 for update`, [id])).rows[0];
    if (!b) { await client.query('rollback'); return res.status(404).json({ error: 'Borderô não encontrado' }); }
    if (b.situacao === 'C') { await client.query('rollback'); return res.status(409).json({ error: 'Borderô excluído/cancelado' }); }
    if (b.dt_pagamento && !String(b.forma_pagamento || '').startsWith('Baixa automática')) {
      await client.query('rollback'); return res.status(409).json({ error: 'Este borderô já foi pago ao cedente. Estorne o pagamento antes de alterar.' });
    }
    const atuais = (await client.query(
      `select t.id, t.numero_doc, coalesce(t.valor_baixa,0) as valor_baixa, t.situacao, t.dt_venc_original::text as venc_orig,
              t.valor_titulo, t.valor_despesa, t.float_dias, t.dt_vencimento::text as venc_atual,
              (select count(*)::int from baixa_titulo bt where bt.titulo_id=t.id and bt.estornado=false) as n_baixas
         from titulo t where t.bordero_id=$1 and t.situacao<>'C'`, [id])).rows;
    const porId = new Map(atuais.map(t => [String(t.id), t]));
    const ficam = new Set(titulos.filter(t => t.id && porId.has(String(t.id))).map(t => String(t.id)));
    // data e taxas iguais: título sem mudança de valor, vencimento, float ou tarifa mantém os valores gravados
    const dtAntes = (await client.query(`select dt_movimentacao::text as d from bordero where id=$1`, [id])).rows[0].d;
    const taxasIguais = dtAntes === dtMov && Number(b.perc_desagio) === pDes && Number(b.perc_comissao) === pAdv
      && Number(b.perc_iof != null ? b.perc_iof : 1.88) === pIof && Number(b.perc_iof_adicional != null ? b.perc_iof_adicional : 0.38) === pIofAd;
    let recalcula = ficam.size !== atuais.length;
    // desfaz recompra e pendências antes de mexer nos títulos
    await estornarVinculos(id, client.query.bind(client));

    // títulos que saíram da tela
    for (const t of atuais) {
      if (ficam.has(String(t.id))) continue;
      if (t.n_baixas > 0 || t.situacao === 'B') {
        await client.query('rollback');
        return res.status(409).json({ error: 'O título ' + (t.numero_doc || t.id) + ' já tem baixa/pagamento. Estorne a baixa antes de tirá-lo do borderô.' });
      }
      if (b.simulacao) await client.query(`delete from titulo where id=$1`, [t.id]);
      else await client.query(`update titulo set situacao='C' where id=$1`, [t.id]);
    }

    await client.query(`update bordero set cedente_id=$2, dt_movimentacao=$3::date, perc_desagio=$4, perc_comissao=$5,
                          perc_iof=$6, perc_iof_adicional=$7 where id=$1`, [id, cedenteId, dtMov, pDes, pAdv, pIof, pIofAd]);
    // aviso de duplicidade: títulos que continuam neste borderô não contam entre si (repetição na lista checada à parte)
    if (!permiteDup(req)) {
      const msgs = [];
      const repetido = duplicadoNaLista(titulos);
      if (repetido) msgs.push('O título ' + repetido + ' está lançado duas vezes para o mesmo sacado neste borderô.');
      const idsDaLista = titulos.map(t => Number(t.id)).filter(Boolean);
      for (const t of titulos) {
        const numero = t.numero_doc ? String(t.numero_doc).trim() : null;
        const dup = numero ? await tituloDuplicado(client, { cedenteId, sacadoId: Number(t.sacado_id), numero, excetoIds: idsDaLista }) : null;
        if (dup) msgs.push(msgDuplicado(numero, dup));
      }
      if (msgs.length) { await client.query('rollback'); return respDup(res, msgs); }
    }
    let tId = null;
    for (const t of titulos) {
      const valor = Number(t.valor_titulo), floatD = Number(t.float_dias) || 0, sacadoId = Number(t.sacado_id);
      const venc = String(t.dt_vencimento).slice(0, 10);
      const numero = t.numero_doc ? String(t.numero_doc).trim() : null;
      const existe = t.id && porId.has(String(t.id));
      const antes = existe ? porId.get(String(t.id)) : null;
      if (antes && taxasIguais && r2(antes.valor_despesa) === r2(despPad) && mesmoCalculo(antes, antes.venc_atual, valor, venc, floatD)) {
        await client.query(`update titulo set sacado_id=$2, tipo_doc_id=$3, numero_doc=$4 where id=$1`, [Number(t.id), sacadoId, tipoDocId, numero]);
        continue;
      }
      recalcula = true;
      // título prorrogado: o prazo da operação é o do vencimento original
      const vencOper = (existe && porId.get(String(t.id)).venc_orig) || venc;
      const dias = diasEntre(dtMov, vencEfetivo(vencOper, floatD));
      const c = calcTitulo(valor, dias, pDes, pAdv, pIof, pIofAd, despPad);
      if (existe) {
        await client.query(
          `update titulo set sacado_id=$2, tipo_doc_id=$3, numero_doc=$4, valor_titulo=$5, valor_f_compra=$6, valor_comissao=$7,
             valor_iof=$8, valor_despesa=$9, valor_liquido=$10, qtd_dias=$11, float_dias=$12, dt_vencimento=$13::date,
             saldo_devedor=case
               when exists (select 1 from baixa_titulo bx where bx.titulo_id=$1 and bx.estornado=false and bx.principal > 0)
                 then greatest(0, $5::numeric - (select sum(bx.principal) from baixa_titulo bx where bx.titulo_id=$1 and bx.estornado=false))
               when coalesce(valor_baixa,0)>0 and not exists (select 1 from baixa_titulo bx where bx.titulo_id=$1 and bx.estornado=false)
                 then saldo_devedor
               else $5 end
            where id=$1`,
          [Number(t.id), sacadoId, tipoDocId, numero, valor, c.fator, c.adval, c.iofTotal, c.desp, c.liquido, dias, floatD, venc]);
      } else {
        if (tId == null) tId = Number((await client.query(`select coalesce(max(id),0)+1 as n from titulo`)).rows[0].n);
        await client.query(
          `insert into titulo (id, bordero_id, sacado_id, tipo_doc_id, numero_doc, valor_titulo,
             valor_f_compra, valor_comissao, valor_iof, valor_despesa, valor_liquido, qtd_dias, float_dias,
             situacao, situacao_cobranca_id, dt_vencimento, dt_digitacao)
           values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'N',
             (select id from situacao_cobranca where nome='Em carteira'),$14::date,current_date)`,
          [tId, id, sacadoId, tipoDocId, numero, valor, c.fator, c.adval, c.iofTotal, c.desp, c.liquido, dias, floatD, venc]);
        tId++;
      }
    }
    // títulos com baixa parcial: recompõe o saldo a partir das baixas (o valor pode ter mudado)
    for (const t of atuais) if (ficam.has(String(t.id)) && t.n_baixas > 0) await recalcTituloBaixas(client, t.id);

    const vinc = await aplicarVinculos(client, {
      bId: id, cedenteId, dtMov, simulacao: !!b.simulacao, numero: b.numero,
      recompraIds: req.body.recompra_ids, recVals: req.body.recompra_valores, recDet: req.body.recompra_detalhe,
      recompraJuros: req.body.recompra_juros, recompraTaxas: req.body.recompra_taxas,
      pendenciaIds: req.body.pendencia_ids, user: req.user });
    if (recalcula) await recalcBordero(id, client.query.bind(client));
    const net = Number((await client.query(`select coalesce(valor_liquido,0)-coalesce(valor_recompra,0)-coalesce(valor_pendencias,0) as net from bordero where id=$1`, [id])).rows[0].net);
    if (!b.simulacao && (net <= 0.005 || b.dt_pagamento)) await pagarAutomatico(id, client.query.bind(client));
    await client.query('commit');
    res.json({ ok: true, bordero_id: id, numero: b.numero, simulacao: !!b.simulacao, recompra: vinc.recompraComJuros, liquido_a_pagar: Math.round(net * 100) / 100 });
  } catch (err) {
    try { await client.query('rollback'); } catch (e) { /* fora da transação */ }
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// POST /borderos/:id/titulos {sacado_id, numero_doc, valor_titulo, dt_vencimento, float_dias, tipo_doc_id}
//   -> inclui um título novo num borderô já gravado (modo Alterar), calculado com as taxas do borderô
router.post('/borderos/:id/titulos', exigeLogin, exigeDiretoria, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const b = (await client.query(
      `select *, dt_movimentacao::text as base_mov from bordero where id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    if (b.situacao === 'C') return res.status(409).json({ error: 'Borderô excluído/cancelado não recebe títulos' });
    if (b.dt_pagamento && !String(b.forma_pagamento || '').startsWith('Baixa automática')) return res.status(409).json({ error: 'Este borderô já foi pago ao cedente. Estorne o pagamento antes de incluir títulos.' });
    const valor = Number(req.body.valor_titulo);
    if (!(valor > 0)) return res.status(400).json({ error: 'Informe o valor do título' });
    const venc = String(req.body.dt_vencimento || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(venc)) return res.status(400).json({ error: 'Informe o vencimento' });
    if (b.base_mov && venc < b.base_mov) return res.status(400).json({ error: 'O vencimento não pode ser anterior à data do borderô (' + b.base_mov.split('-').reverse().join('/') + ').' });
    const sacadoId = Number(req.body.sacado_id);
    if (!sacadoId) return res.status(400).json({ error: 'Escolha o sacado' });
    const numeroDoc = req.body.numero_doc ? String(req.body.numero_doc).trim() : null;
    const floatD = Number(req.body.float_dias) || 0;
    // tipo e despesa por título seguem os títulos que o borderô já tem (não misturar tipos)
    const ref = (await client.query(
      `select tipo_doc_id, coalesce(valor_despesa,0) as desp from titulo where bordero_id=$1 and situacao<>'C' order by id limit 1`, [id])).rows[0];
    const tipoBody = Number(req.body.tipo_doc_id) || null;
    if (ref && ref.tipo_doc_id && tipoBody && Number(ref.tipo_doc_id) !== tipoBody)
      return res.status(400).json({ error: 'Não misture tipos de documento no mesmo borderô.' });
    const tipoDocId = (ref && ref.tipo_doc_id) || tipoBody;
    if (!tipoDocId) return res.status(400).json({ error: 'Escolha o tipo de documento' });
    const desp = ref ? Number(ref.desp) || 0 : 0;

    await client.query('begin');
    if (numeroDoc && !permiteDup(req)) {
      const dup = await tituloDuplicado(client, { cedenteId: b.cedente_id, sacadoId, numero: numeroDoc });
      if (dup) { await client.query('rollback'); return respDup(res, [msgDuplicado(numeroDoc, dup)]); }
    }
    const pIofAd = b.perc_iof_adicional != null ? Number(b.perc_iof_adicional) : 0.38;
    const dias = diasEntre(b.base_mov, vencEfetivo(venc, floatD));
    const c = calcTitulo(valor, dias, Number(b.perc_desagio) || 0, Number(b.perc_comissao) || 0, pIofGravado(b.perc_iof), pIofAd, desp);
    const tId = Number((await client.query(`select coalesce(max(id),0)+1 as n from titulo`)).rows[0].n);
    await client.query(
      `insert into titulo (id, bordero_id, sacado_id, tipo_doc_id, numero_doc, valor_titulo,
         valor_f_compra, valor_comissao, valor_iof, valor_despesa, valor_liquido, qtd_dias, float_dias,
         situacao, situacao_cobranca_id, dt_vencimento, dt_digitacao)
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'N',
         (select id from situacao_cobranca where nome='Em carteira'),$14::date,current_date)`,
      [tId, id, sacadoId, tipoDocId, numeroDoc, valor, c.fator, c.adval, c.iofTotal, c.desp, c.liquido, dias, floatD, venc]);
    await recalcBordero(id, client.query.bind(client));
    await atualizaPagAutomatico(id, client.query.bind(client));
    await client.query('commit');
    res.json({ ok: true, titulo_id: tId });
  } catch (err) {
    try { await client.query('rollback'); } catch (e) { /* já fora da transação */ }
    res.status(500).json({ error: String(err.message || err) });
  } finally { client.release(); }
});

// PATCH /borderos/:id -> altera cedente e/ou taxas do borderô e RECALCULA todos os títulos
router.patch('/borderos/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query(`select *, dt_movimentacao::text as base_mov from bordero where id=$1`, [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });

    const cedente = req.body.cedente_id != null ? Number(req.body.cedente_id) : b.cedente_id;
    const pDes = req.body.perc_desagio  != null ? Number(req.body.perc_desagio)  : Number(b.perc_desagio);
    const pAdv = req.body.perc_comissao != null ? Number(req.body.perc_comissao) : Number(b.perc_comissao);
    const pIof = req.body.perc_iof      != null ? Number(req.body.perc_iof)      : pIofGravado(b.perc_iof);
    const pIofAd = req.body.perc_iof_adicional != null ? Number(req.body.perc_iof_adicional) : Number(b.perc_iof_adicional != null ? b.perc_iof_adicional : 0.38);

    // data do borderô também pode mudar (recalcula os dias de todos os títulos)
    let novaData = b.base_mov;
    if (req.body.dt_movimentacao) {
      const d = String(req.body.dt_movimentacao).slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return res.status(400).json({ error: 'Data do borderô inválida' });
      const antes = (await query(`select count(*)::int n from titulo where bordero_id=$1 and situacao<>'C' and dt_vencimento < $2::date`, [id, d])).rows[0].n;
      if (antes) return res.status(400).json({ error: antes + ' título(s) vencem antes da nova data do borderô.' });
      novaData = d;
    }
    await query(`update bordero set cedente_id=$1, perc_desagio=$2, perc_comissao=$3, perc_iof=$4, perc_iof_adicional=$5, dt_movimentacao=$7::date where id=$6`,
      [cedente, pDes, pAdv, pIof, pIofAd, id, novaData]);
    // só o cedente mudou: nada a recalcular
    const mudou = novaData !== b.base_mov || pDes !== Number(b.perc_desagio) || pAdv !== Number(b.perc_comissao)
      || pIof !== pIofGravado(b.perc_iof) || pIofAd !== Number(b.perc_iof_adicional != null ? b.perc_iof_adicional : 0.38);
    if (!mudou) return res.json({ ok: true });
    b.base_mov = novaData;

    // recalcula cada título não cancelado com as novas taxas
    const tits = (await query(
      `select id, valor_titulo, coalesce(dt_venc_original, dt_vencimento)::text as venc, qtd_dias, coalesce(float_dias,0) as float_dias, valor_despesa
         from titulo where bordero_id=$1 and situacao<>'C'`, [id])).rows;
    for (const t of tits) {
      let dias = Number(t.qtd_dias) || 0;
      if (b.base_mov && t.venc) dias = diasEntre(b.base_mov, vencEfetivo(t.venc, t.float_dias));
      const c = calcTitulo(Number(t.valor_titulo), dias, pDes, pAdv, pIof, pIofAd, Number(t.valor_despesa) || 0);
      await query(`update titulo set qtd_dias=$1, valor_f_compra=$2, valor_comissao=$3, valor_iof=$4, valor_liquido=$5 where id=$6`,
        [dias, c.fator, c.adval, c.iofTotal, c.liquido, t.id]);
    }
    await recalcBordero(id);
    await atualizaPagAutomatico(id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /sacados/:id/historico[?todos=1] -> títulos do sacado nas DUAS empresas (pop-up do Novo borderô/Simulador,
// pedido do Leo 15/12/2026). Padrão: só em aberto (N/P, inclusive irrecuperável/cartório); todos=1 traz também baixados.
// Conta o mesmo CPF/CNPJ em cadastros repetidos. Sem simulação, título cancelado ou borderô cancelado.
// "vencido" segue a regra do sistema: vencimento até o último dia útil antes de hoje.
router.get('/sacados/:id/historico', async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'Sacado inválido' });
    const todos = req.query.todos === '1';
    const sac = (await query(`select id, nome, cpf_cnpj from pessoa where id=$1`, [id])).rows[0];
    if (!sac) return res.status(404).json({ error: 'Sacado não encontrado' });
    const VENC_ATE = await vencAte();
    const base = `from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa c on c.id = b.cedente_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
        where t.sacado_id in (select p.id from pessoa p where p.id = $1
                 or (length(regexp_replace(coalesce($2,''),'\\D','','g')) >= 11
                     and regexp_replace(coalesce(p.cpf_cnpj,''),'\\D','','g') = regexp_replace(coalesce($2,''),'\\D','','g')))
          and not coalesce(b.simulacao,false) and coalesce(b.situacao,'') <> 'C' and coalesce(t.situacao,'') <> 'C'`;
    const p = [id, sac.cpf_cnpj || ''];
    const cont = (await query(
      `select count(*) filter (where t.situacao in ('N','P'))::int as abertos,
              count(*) filter (where t.situacao = 'B')::int as baixados ${base}`, p)).rows[0];
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento, t.situacao, t.dt_baixa, t.valor_baixa,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_devedor,
              (t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005) as parcial,
              (t.situacao in ('N','P') and t.dt_vencimento <= ${VENC_ATE}) as vencido,
              t.situacao_cobranca_id, sc.nome as situacao_cobranca,
              b.id as bordero_id, b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa,
              (select max(bt.dt_baixa)::text from baixa_titulo bt where bt.titulo_id = t.id and bt.estornado = false) as ult_baixa_dt,
              (case when t.situacao in ('N','P') then ${JPEND_SQL('t')} else 0 end) as juros_pendentes,
              c.nome as cedente, td.descricao as tipo_doc,
              t.alinea_devolucao, t.dt_devolucao::text as dt_devolucao,
              coalesce(t.dt_venc_original, t.dt_vencimento)::text as venc_original,
              t.dt_prorrogacao::text as dt_prorrogacao, t.recompra_bordero_id, t.cobranca_retorno, t.baixa_pagante
         ${base} ${todos ? '' : `and t.situacao in ('N','P')`}
        order by (t.situacao in ('N','P')) desc,
                 (case when t.situacao in ('N','P') then t.dt_vencimento end) asc nulls last,
                 t.dt_baixa desc nulls last, t.dt_vencimento desc nulls last, t.id desc
        limit 500`, p)).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));
    if (rows.length) await anexarHistorico(rows);
    res.json({ sacado: sac, abertos: cont.abertos, baixados: cont.baixados, titulos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /sacados?q= -> busca sacados (nome/CNPJ) p/ o modo Alterar
router.get('/sacados', async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ sacados: [] });
    const params = [];
    const cond = condBusca(q, params, { nomes: ['nome'], docs: ['cpf_cnpj'] });
    const inicio = ordemInicio(q, params, 'nome');
    const rows = (await query(
      `select id, nome, cpf_cnpj, status from pessoa
        where eh_sacado and ${cond}${req.query.ativos === '1' ? ' and not coalesce(inativo,false)' : ''} order by ${inicio} desc, nome limit 20`, params)).rows;
    res.json({ sacados: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// ===== RELATÓRIOS =====
// GET /dashboard?empresa= -> números reais p/ a tela inicial (GRÁFICO): KPIs, série mensal
//   aberto×pagos, concentração por sacado e por cedente, e vencidos em aberto.
// Últimos números gravados dos gráficos (por empresa). A tela mostra estes na hora
// e pede o cálculo novo em segundo plano; cada cálculo novo regrava o registro.
// Situações de cobrança que contam no INÍCIO/gráficos (Leo, 07/12): Em carteira, Acordo
// financeiro, Cheque reapresentado, Cheque devolvido e Retirado da Serasa. Ficam de fora
// Acordo jurídico, Cartório / protesto, Negativado na Serasa e Irrecuperável.
// (ids lidos por nome; vira uma lista fixa "in (1,2,...)", que funciona dentro de filter ())
async function cobAtiva() {
  const ids = (await query(`select id from situacao_cobranca where nome in
    ('Em carteira','Acordo financeiro','Cheque reapresentado','Cheque devolvido','Retirado da Serasa')`)).rows
    .map(r => Number(r.id)).filter(Number.isInteger);
  return `coalesce(t.situacao_cobranca_id,1) in (${ids.length ? ids.join(',') : 1})`;
}
async function lerCacheGrafico(chave) {
  const r = (await query('select dados, atualizado_em from dashboard_cache where chave=$1', [chave])).rows[0];
  return r ? Object.assign({}, r.dados, { atualizado_em: r.atualizado_em }) : null;
}
async function gravarCacheGrafico(chave, dados) {
  try {
    await query(`insert into dashboard_cache (chave, dados, atualizado_em) values ($1, $2, now())
                 on conflict (chave) do update set dados = excluded.dados, atualizado_em = now()`, [chave, JSON.stringify(dados)]);
  } catch (e) { console.error('cache gráfico:', e.message); }
}

// GET /dashboard/abertos?ids=1,2,3 -> quais desses títulos ainda estão em aberto (N/P).
// O INÍCIO mostra primeiro os últimos números guardados e o cálculo novo leva alguns
// segundos; com esta checagem rápida, título já baixado (ex.: arquivo retorno) sai na hora
// da lista "Títulos vencidos" (Leo, 18/12/2026).
router.get('/dashboard/abertos', exigeLogin, async (req, res) => {
  try {
    const ids = String(req.query.ids || '').split(',').map(Number).filter(n => Number.isInteger(n) && n > 0).slice(0, 100);
    if (!ids.length) return res.json({ abertos: [] });
    const rows = (await query(`select id from titulo where id = any($1::bigint[]) and situacao in ('N','P')`, [ids])).rows;
    res.json({ abertos: rows.map(r => Number(r.id)) });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

router.get('/dashboard', exigeLogin, async (req, res) => {
  try {
    const emp = (req.query.empresa === '1' || req.query.empresa === '2') ? Number(req.query.empresa) : null;
    const chave = 'dash-' + (emp || 0);
    // ?rapido=1 -> devolve só os últimos números gravados (instantâneo)
    if (req.query.rapido === '1') return res.json(await lerCacheGrafico(chave) || { vazio: true });
    const eCond = emp ? ` and b.empresa_id = ${emp}` : '';
    // Gráficos/INÍCIO enxergam só cedentes e sacados ativos e só títulos "Ativos" (N/P)
    // cuja situação de cobrança conta como carteira ativa (pedido do Leo, 07/12).
    const COB_ATIVA = await cobAtiva();
    const ab = `t.situacao in ('N','P') and ${COB_ATIVA}`;
    const aCond = `coalesce(c.inativo,false)=false and coalesce(s.inativo,false)=false`;
    const J = `join bordero b on b.id=t.bordero_id left join pessoa c on c.id=b.cedente_id left join pessoa s on s.id=t.sacado_id`;
    // Dias úteis (pedido do Leo, 06/12): vencimento em fim de semana/feriado passa para o
    // próximo dia útil. Só é VENCIDO o título cujo vencimento efetivo já passou, ou seja,
    // dt_vencimento <= último dia útil antes de hoje (L). Feriados: fixos nacionais + tabela feriado.
    const hojeS = (await query(`select current_date::text as d`)).rows[0].d;
    const iso = d => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const passo = (s, n) => { const x = new Date(s + 'T00:00:00'); do { x.setDate(x.getDate() + n); } while (!diaUtil(x, FER)); return iso(x); };
    const hojeUtil = diaUtil(new Date(hojeS + 'T00:00:00'), FER);
    const L = ultimoUtilAntes(hojeS, FER); // último dia útil antes de hoje
    const L2 = passo(L, -1);               // dia útil anterior a L ("vencidos ontem" = (L2, L])
    const N = passo(hojeS, 1);             // próximo dia útil depois de hoje
    const vc = `t.dt_vencimento <= '${L}'::date`;                                   // vencido
    const hj = hojeUtil ? `t.dt_vencimento > '${L}'::date and t.dt_vencimento <= current_date` : 'false';
    const am = `t.dt_vencimento > '${hojeUtil ? hojeS : L}'::date and t.dt_vencimento <= '${N}'::date`;
    const on = `t.dt_vencimento > '${L2}'::date and ${vc}`;
    // KPIs: vence hoje, amanhã, carteira em aberto, líquido da carteira, e vencidos
    const p_kpi = (query(`
      select
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${hj}),0) as hoje_v,
        count(*) filter (where ${ab} and ${hj}) as hoje_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${am}),0) as amanha_v,
        count(*) filter (where ${ab} and ${am}) as amanha_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab}),0) as carteira_v,
        count(*) filter (where ${ab}) as carteira_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and not (${vc})),0) as aberto_v,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${vc}),0) as venc_v,
        count(*) filter (where ${ab} and ${vc}) as venc_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${on}),0) as vb0_v,
        count(*) filter (where ${ab} and ${on}) as vb0_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-7),0) as vb1_v,
        count(*) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-7) as vb1_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-15),0) as vb2_v,
        count(*) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-15) as vb2_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-180),0) as vb3_v,
        count(*) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-180) as vb3_q,
        coalesce(sum(t.valor_titulo) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-365),0) as vb4_v,
        count(*) filter (where ${ab} and ${vc} and t.dt_vencimento >= current_date-365) as vb4_q
      from titulo t ${J} where ${aCond} and coalesce(b.simulacao,false)=false${eCond}`)).then(r => r.rows[0]);
    // série mensal (12 meses) por mês de vencimento: valor em aberto x valor pago (baixado)
    const p_serie = (query(`
      with meses as (
        select to_char(d,'YYYY-MM') ym, (array['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'])[extract(month from d)::int] rot
        from generate_series(date_trunc('month',current_date) - interval '11 month', date_trunc('month',current_date), interval '1 month') d
      ),
      agg as (
        select to_char(t.dt_vencimento,'YYYY-MM') ym,
               coalesce(sum(t.valor_titulo) filter (where ${ab}),0) aberto,
               coalesce(sum(t.valor_titulo) filter (where t.situacao='B'),0) pagos
        from titulo t ${J}
        where ${aCond} and coalesce(b.simulacao,false)=false${eCond}
          and t.dt_vencimento >= date_trunc('month',current_date) - interval '11 month'
        group by 1
      )
      select m.ym, m.rot, coalesce(a.aberto,0) aberto, coalesce(a.pagos,0) pagos
      from meses m left join agg a on a.ym=m.ym order by m.ym`)).then(r => r.rows);
    // concentração por sacado e por cedente (valor em aberto)
    const p_topSac = (query(`
      select s.nome, coalesce(sum(t.valor_titulo),0) v
      from titulo t ${J}
      where ${ab} and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
      group by s.nome order by v desc nulls last limit 6`)).then(r => r.rows);
    const p_topCed = (query(`
      select c.nome, coalesce(sum(t.valor_titulo),0) v
      from titulo t ${J}
      where ${ab} and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
      group by c.nome order by v desc nulls last limit 6`)).then(r => r.rows);
    // concentração por portador (carteira/acordo/irrecuperável...) e por tipo de documento
    const p_topPort = (query(`
      select coalesce(pr.descricao,'(sem portador)') nome, coalesce(sum(t.valor_titulo),0) v
      from titulo t ${J} left join portador pr on pr.id=t.portador_id
      where ${ab} and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
      group by 1 order by v desc nulls last limit 6`)).then(r => r.rows);
    const p_topTipo = (query(`
      select coalesce(td.descricao,'(sem tipo)') nome, coalesce(sum(t.valor_titulo),0) v
      from titulo t ${J} left join tipo_documento td on td.id=t.tipo_doc_id
      where ${ab} and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
      group by 1 order by v desc nulls last limit 6`)).then(r => r.rows);
    // operação por mês (12 meses) por mês de digitação: volume, receita, taxa média, prazo médio
    // guardas contra títulos com valores corrompidos na migração (deságio > valor, taxa/prazo absurdos)
    const p_opSerie = (query(`
      with meses as (
        select to_char(d,'YYYY-MM') ym, (array['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'])[extract(month from d)::int] rot
        from generate_series(date_trunc('month',current_date) - interval '11 month', date_trunc('month',current_date), interval '1 month') d
      ),
      agg as (
        select to_char(t.dt_digitacao,'YYYY-MM') ym,
               coalesce(sum(t.valor_titulo),0) volume,
               coalesce(count(*),0) qtd,
               coalesce(sum(case when coalesce(t.valor_f_compra,0) between 0 and t.valor_titulo
                    then coalesce(t.valor_f_compra,0)+coalesce(t.valor_comissao,0)+coalesce(t.valor_despesa,0) else 0 end),0) receita,
               case when coalesce(sum(t.valor_titulo) filter (where t.valor_f_compra between 0 and t.valor_titulo and t.qtd_dias between 1 and 3650),0) > 0
                    then sum(t.valor_f_compra*3000.0/t.qtd_dias) filter (where t.valor_f_compra between 0 and t.valor_titulo and t.qtd_dias between 1 and 3650)
                       / sum(t.valor_titulo) filter (where t.valor_f_compra between 0 and t.valor_titulo and t.qtd_dias between 1 and 3650) else 0 end taxa,
               case when coalesce(sum(t.valor_titulo) filter (where t.qtd_dias between 0 and 3650),0) > 0
                    then sum(t.qtd_dias*t.valor_titulo) filter (where t.qtd_dias between 0 and 3650)
                       / sum(t.valor_titulo) filter (where t.qtd_dias between 0 and 3650) else 0 end prazo
        from titulo t ${J}
        where t.situacao <> 'C' and coalesce(t.situacao_cobranca_id,1) <> 9 and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
          and t.dt_digitacao >= date_trunc('month',current_date) - interval '11 month'
        group by 1
      )
      select m.ym, m.rot, coalesce(a.volume,0) volume, coalesce(a.qtd,0) qtd, coalesce(a.receita,0) receita,
             coalesce(a.taxa,0) taxa, coalesce(a.prazo,0) prazo
      from meses m left join agg a on a.ym=m.ym order by m.ym`)).then(r => r.rows);
    // vencidos em aberto (lista) - maiores atrasos recentes
    // + última cobrança enviada AO SACADO deste título p/ a cartinha (relação ao cedente não conta — Leo, 15/12)
    const p_vencidos = (query(`
      select v.*, cb.dt_envio as cobrado_em, cb.canal as cobrado_canal, cb.criado_por as cobrado_por,
             cb.alvo as cobrado_alvo
      from (
        select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento,
               (current_date - t.dt_vencimento) as dias_atraso, (${on}) as ontem, s.nome as sacado, b.empresa_id
        from titulo t ${J}
        where ${ab} and ${aCond} and ${vc} and coalesce(b.simulacao,false)=false${eCond}
        order by t.dt_vencimento desc limit 12) v
      left join lateral (
        select e.dt_envio, e.canal, e.criado_por,
               case when e.cedente_id is not null then 'cedente' else 'sacado' end as alvo
          from cobranca_envio e where v.id = any(e.titulo_ids) and e.cedente_id is null
         order by e.dt_envio desc limit 1) cb on true
      order by v.dt_vencimento desc`)).then(r => r.rows);
    // as consultas rodam ao mesmo tempo (antes rodavam uma depois da outra)
    const [kpi, serie, topSac, topCed, topPort, topTipo, opSerie, vencidos] = await Promise.all([
      p_kpi, p_serie, p_topSac, p_topCed, p_topPort, p_topTipo, p_opSerie, p_vencidos]);
    kpi.venc = [
      { short: 'ontem', v: +kpi.vb0_v, q: +kpi.vb0_q },
      { short: '7 dias', v: +kpi.vb1_v, q: +kpi.vb1_q },
      { short: '15 dias', v: +kpi.vb2_v, q: +kpi.vb2_q },
      { short: '6 meses', v: +kpi.vb3_v, q: +kpi.vb3_q },
      { short: '1 ano', v: +kpi.vb4_v, q: +kpi.vb4_q }
    ];
    const dados = { kpi, serie, opSerie, topSacados: topSac, topCedentes: topCed, topPortadores: topPort, topTipoDoc: topTipo, vencidos };
    await gravarCacheGrafico(chave, dados);
    res.json(Object.assign({ atualizado_em: new Date().toISOString() }, dados));
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /graficos-carteira?empresa= -> séries mais pesadas (carregadas sob demanda):
//   evolução da carteira (saldo em aberto no fim de cada mês), inadimplência (% vencido no mês)
//   e recompras por mês. Mesmas regras: empresa, só ativos, sem simulação/cancelado.
router.get('/graficos-carteira', exigeLogin, async (req, res) => {
  try {
    const emp = (req.query.empresa === '1' || req.query.empresa === '2') ? Number(req.query.empresa) : null;
    const chave = 'carteira-' + (emp || 0);
    if (req.query.rapido === '1') return res.json(await lerCacheGrafico(chave) || { vazio: true });
    const COB_ATIVA = await cobAtiva();
    const eCond = emp ? ` and b.empresa_id = ${emp}` : '';
    const aCond = `coalesce(c.inativo,false)=false and coalesce(s.inativo,false)=false`;
    const J = `join bordero b on b.id=t.bordero_id left join pessoa c on c.id=b.cedente_id left join pessoa s on s.id=t.sacado_id`;
    // saldo da carteira e vencido no fim de cada mês (snapshot ponto-no-tempo)
    const p_snap = (query(`
      with meses as (
        select to_char(d,'YYYY-MM') ym, (array['jan','fev','mar','abr','mai','jun','jul','ago','set','out','nov','dez'])[extract(month from d)::int] rot,
               least((d + interval '1 month' - interval '1 day')::date, current_date) fim
        from generate_series(date_trunc('month',current_date) - interval '11 month', date_trunc('month',current_date), interval '1 month') d
      )
      select m.ym, m.rot,
        coalesce(sum(t.valor_titulo) filter (where t.dt_digitacao <= m.fim and (t.dt_baixa is null or t.dt_baixa > m.fim) and t.situacao <> 'C' and ${COB_ATIVA}),0) carteira,
        coalesce(sum(t.valor_titulo) filter (where t.dt_digitacao <= m.fim and (t.dt_baixa is null or t.dt_baixa > m.fim) and t.situacao <> 'C' and ${COB_ATIVA} and t.dt_vencimento < m.fim),0) vencido
      from meses m
      join bordero b on coalesce(b.simulacao,false)=false${eCond}
      join titulo t on t.bordero_id = b.id
      left join pessoa c on c.id=b.cedente_id
      left join pessoa s on s.id=t.sacado_id
      where ${aCond}
      group by m.ym, m.rot order by m.ym`)).then(r => r.rows);
    // recompras por mês (pela data da baixa/recompra)
    const p_rec = (query(`
      select to_char(t.dt_baixa,'YYYY-MM') ym, coalesce(sum(t.valor_titulo),0) v, count(*) q
      from titulo t ${J}
      where t.recompra_bordero_id is not null and ${aCond} and coalesce(b.simulacao,false)=false${eCond}
        and t.dt_baixa >= date_trunc('month',current_date) - interval '11 month'
      group by 1`)).then(r => r.rows);
    const [snap, rec] = await Promise.all([p_snap, p_rec]);
    const recMap = {}; rec.forEach(r => { recMap[r.ym] = { v: +r.v, q: +r.q }; });
    const serie = snap.map(m => {
      const cart = +m.carteira, venc = +m.vencido;
      return {
        ym: m.ym, rot: m.rot, carteira: cart, vencido: venc,
        inadimplencia: cart > 0 ? Math.round(venc / cart * 10000) / 100 : 0,
        recompras: (recMap[m.ym] && recMap[m.ym].v) || 0,
        recompras_q: (recMap[m.ym] && recMap[m.ym].q) || 0
      };
    });
    await gravarCacheGrafico(chave, { serie });
    res.json({ serie, atualizado_em: new Date().toISOString() });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/titulos -> listagem de títulos para relatório, com totais
//   filtros: empresa (1/2/vazio=ambas), situacao (ativos/N/P/B/C/todos), de/ate (vencimento),
//            por (cedente/sacado), q, sitcob
router.get('/relatorios/titulos', exigeLogin, async (req, res) => {
  try {
    const por = req.query.por === 'sacado' ? 'sacado' : 'cedente';
    const empresa = (req.query.empresa === '1' || req.query.empresa === '2') ? Number(req.query.empresa) : null;
    const sit = req.query.situacao || 'todos';
    const where = []; const p = [];
    if (empresa) { p.push(empresa); where.push(`b.empresa_id = $${p.length}`); }
    if (sit === 'ativos') where.push(`t.situacao in ('N','P')`);
    else if (['N', 'P', 'B', 'C'].includes(sit)) { p.push(sit); where.push(`t.situacao = $${p.length}`); }
    if (req.query.sitcob) { p.push(Number(req.query.sitcob)); where.push(`t.situacao_cobranca_id = $${p.length}`); }
    const dcol = req.query.data === 'emissao' ? 't.dt_digitacao' : (req.query.data === 'baixa' ? 't.dt_baixa' : 't.dt_vencimento');
    const docQ = String(req.query.doc || '').trim();
    if (docQ) { p.push('%' + docQ.replace(/[\\%_]/g, (m) => '\\' + m) + '%'); where.push(`t.numero_doc ilike $${p.length}`); }
    const deV = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : null;
    const ateV = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : null;
    if (deV) { p.push(deV); where.push(`${dcol} >= $${p.length}::date`); }
    if (ateV) { p.push(ateV); where.push(`${dcol} <= $${p.length}::date`); }
    const q = String(req.query.q || '').trim();
    if (q) {
      const alvo = por === 'sacado' ? 's' : 'c';
      where.push(condBusca(q, p, { nomes: [`${alvo}.nome`], docs: [`${alvo}.cpf_cnpj`] }));
    }
    const wsql = where.length ? 'where ' + where.join(' and ') : '';
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, coalesce(nullif(t.valor_liquido,0),t.valor_titulo) as valor_liquido,
              t.dt_vencimento::text as dt_vencimento, t.dt_digitacao::text as dt_emissao, t.situacao, t.nosso_numero,
              t.dt_baixa::text as dt_baixa, coalesce(t.valor_baixa,0) as valor_baixa,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_devedor,
              (t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005) as parcial,
              b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa,
              c.nome as cedente, s.nome as sacado, td.descricao as tipo_doc, sc.nome as situacao_cobranca
         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa c on c.id = b.cedente_id
         left join pessoa s on s.id = t.sacado_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
         ${wsql}
         ${(sit === 'B' || req.query.data === 'baixa') ? 'order by t.dt_baixa desc nulls last, t.id desc' : 'order by t.dt_vencimento nulls last, t.id'}
         limit 3000`, p)).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));
    // baixa parcial: o valor que entra no total é o saldo depois da baixa (o original fica só como lembrete)
    const tot = rows.reduce((a, r) => { a.valor += Number(r.parcial ? r.saldo_devedor : r.valor_titulo) || 0; a.liquido += Number(r.valor_liquido) || 0; return a; }, { valor: 0, liquido: 0 });
    res.json({ titulos: rows, resumo: { qtd: rows.length, valor: tot.valor, liquido: tot.liquido, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/borderos -> borderôs com totais (empresa, de/ate por movimentação, q cedente, situacao)
router.get('/relatorios/borderos', exigeLogin, async (req, res) => {
  try {
    const where = ['coalesce(b.simulacao,false) = false']; const p = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); where.push(`b.empresa_id = $${p.length}`); }
    if (['N', 'C', 'T'].includes(req.query.situacao)) { p.push(req.query.situacao); where.push(`b.situacao = $${p.length}`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { p.push(req.query.de); where.push(`b.dt_movimentacao >= $${p.length}::date`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { p.push(req.query.ate); where.push(`b.dt_movimentacao <= $${p.length}::date`); }
    const q = String(req.query.q || '').trim();
    if (q) where.push(condBusca(q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    const rows = (await query(
      `select b.id, b.numero, b.dt_movimentacao::text as dt_movimentacao, b.situacao,
              b.empresa_id, e.nome_fantasia as empresa, c.nome as cedente,
              b.valor_titulos, b.valor_liquido,
              (select count(*) from titulo t where t.bordero_id=b.id) as qtd_titulos
         from bordero b join empresa e on e.id=b.empresa_id left join pessoa c on c.id=b.cedente_id
        where ${where.join(' and ')}
        order by b.dt_movimentacao desc nulls last, b.id desc limit 3000`, p)).rows;
    const tot = rows.reduce((a, r) => { a.titulos += Number(r.valor_titulos) || 0; a.liquido += Number(r.valor_liquido) || 0; return a; }, { titulos: 0, liquido: 0 });
    res.json({ borderos: rows, resumo: { qtd: rows.length, valor_titulos: tot.titulos, valor_liquido: tot.liquido, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/cedentes -> cedentes com títulos em aberto e última operação
router.get('/relatorios/cedentes', exigeLogin, async (req, res) => {
  try {
    const VENC_ATE = await vencAte();
    const p = []; const bcond = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); bcond.push(`b.empresa_id = $${p.length}`); }
    const bOn = bcond.length ? ' and ' + bcond.join(' and ') : '';
    const cwhere = ['c.eh_cedente = true']; const q = String(req.query.q || '').trim();
    if (q) cwhere.push(condBusca(q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    const having = req.query.aberto === '1' ? `having count(t.id) filter (where t.situacao in ('N','P')) > 0` : '';
    const rows = (await query(
      `select c.id, c.nome, c.cpf_cnpj, c.status,
              count(t.id) filter (where t.situacao in ('N','P')) as qtd_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P')),0) as valor_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P') and t.dt_vencimento<=${VENC_ATE}),0) as valor_vencido,
              max(b.dt_movimentacao)::text as ultima_mov
         from pessoa c
         left join bordero b on b.cedente_id=c.id${bOn}
         left join titulo t on t.bordero_id=b.id
        where ${cwhere.join(' and ')}
        group by c.id ${having}
        order by valor_aberto desc, c.nome limit 3000`, p)).rows;
    const tot = rows.reduce((a, r) => { a.aberto += Number(r.valor_aberto) || 0; a.venc += Number(r.valor_vencido) || 0; return a; }, { aberto: 0, venc: 0 });
    res.json({ cedentes: rows, resumo: { qtd: rows.length, valor_aberto: tot.aberto, valor_vencido: tot.venc, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/sacados -> sacados com títulos em aberto e vencidos
router.get('/relatorios/sacados', exigeLogin, async (req, res) => {
  try {
    const VENC_ATE = await vencAte();
    const p = []; const bcond = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); bcond.push(`b.empresa_id = $${p.length}`); }
    const bOn = bcond.length ? ' and ' + bcond.join(' and ') : '';
    const swhere = ['s.eh_sacado = true']; const q = String(req.query.q || '').trim();
    if (q) swhere.push(condBusca(q, p, { nomes: ['s.nome'], docs: ['s.cpf_cnpj'] }));
    const having = req.query.aberto === '1' ? `having count(t.id) filter (where t.situacao in ('N','P')) > 0` : '';
    const rows = (await query(
      `select s.id, s.nome, s.cpf_cnpj,
              count(t.id) filter (where t.situacao in ('N','P')) as qtd_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P')),0) as valor_aberto,
              coalesce(sum(t.valor_titulo) filter (where t.situacao in ('N','P') and t.dt_vencimento<=${VENC_ATE}),0) as valor_vencido
         from pessoa s
         left join titulo t on t.sacado_id=s.id
         left join bordero b on b.id=t.bordero_id${bOn}
        where ${swhere.join(' and ')}
        group by s.id ${having}
        order by valor_aberto desc, s.nome limit 3000`, p)).rows;
    const tot = rows.reduce((a, r) => { a.aberto += Number(r.valor_aberto) || 0; a.venc += Number(r.valor_vencido) || 0; return a; }, { aberto: 0, venc: 0 });
    res.json({ sacados: rows, resumo: { qtd: rows.length, valor_aberto: tot.aberto, valor_vencido: tot.venc, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/risco -> exposição e atraso por cedente (análise de risco)
//   filtros: empresa (1/2/vazio=ambas), q, mostrar=expostos|vencidos|todos
router.get('/relatorios/risco', exigeLogin, async (req, res) => {
  try {
    const VENC_ATE = await vencAte();
    const p = []; const bcond = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); bcond.push(`b.empresa_id = $${p.length}`); }
    const bOn = bcond.length ? ' and ' + bcond.join(' and ') : '';
    const cwhere = ['c.eh_cedente = true']; const q = String(req.query.q || '').trim();
    if (q) cwhere.push(condBusca(q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    const mostrar = req.query.mostrar || 'expostos';
    const ab = `t.situacao in ('N','P')`;
    const having = mostrar === 'vencidos'
      ? `having coalesce(sum(t.valor_titulo) filter (where ${ab} and t.dt_vencimento <= ${VENC_ATE}),0) > 0`
      : (mostrar === 'todos' ? '' : `having coalesce(sum(t.valor_titulo) filter (where ${ab}),0) > 0`);
    const rows = (await query(
      `select c.id, c.nome, c.cpf_cnpj, c.status, c.risco_score, r.descricao as restricao,
              coalesce(c.limite,0) as limite,
              coalesce(sum(t.valor_titulo) filter (where ${ab}),0) as em_aberto,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and t.dt_vencimento > ${VENC_ATE}),0) as a_vencer,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and t.dt_vencimento <= ${VENC_ATE}),0) as vencido,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and current_date - t.dt_vencimento between 1 and 30),0) as d1_30,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and current_date - t.dt_vencimento between 31 and 60),0) as d31_60,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and current_date - t.dt_vencimento between 61 and 90),0) as d61_90,
              coalesce(sum(t.valor_titulo) filter (where ${ab} and current_date - t.dt_vencimento > 90),0) as d90,
              count(distinct t.sacado_id) filter (where ${ab}) as qtd_sacados
         from pessoa c
         left join restricao r on r.id = c.restricao_id
         left join bordero b on b.cedente_id = c.id${bOn}
         left join titulo t on t.bordero_id = b.id
        where ${cwhere.join(' and ')}
        group by c.id, r.descricao ${having}
        order by vencido desc, em_aberto desc, c.nome limit 3000`, p)).rows
      .map(r => ({ ...r, status_label: STATUS_TIT[r.status] || r.status || '—' }));
    const tot = rows.reduce((a, r) => {
      a.aberto += Number(r.em_aberto) || 0; a.venc += Number(r.vencido) || 0;
      a.d1_30 += Number(r.d1_30) || 0; a.d31_60 += Number(r.d31_60) || 0; a.d61_90 += Number(r.d61_90) || 0; a.d90 += Number(r.d90) || 0;
      return a;
    }, { aberto: 0, venc: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90: 0 });
    res.json({ cedentes: rows, resumo: { qtd: rows.length, em_aberto: tot.aberto, vencido: tot.venc, d1_30: tot.d1_30, d31_60: tot.d31_60, d61_90: tot.d61_90, d90: tot.d90, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/financeiro -> uma linha por borderô com cada taxa somada (estilo listagem, paisagem)
//   filtros: empresa (1/2/vazio=ambas), de/ate por dt_movimentacao. Só borderôs efetivados (sem simulação).
router.get('/relatorios/financeiro', exigeLogin, async (req, res) => {
  try {
    const where = ['coalesce(b.simulacao,false) = false', `b.situacao <> 'C'`]; const p = [];
    const dcol = req.query.por === 'emissao' ? 'b.dt_digitacao' : 'b.dt_movimentacao';
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); where.push(`b.empresa_id = $${p.length}`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { p.push(req.query.de); where.push(`${dcol} >= $${p.length}::date`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { p.push(req.query.ate); where.push(`${dcol} <= $${p.length}::date`); }
    const q = String(req.query.q || '').trim();
    if (q) where.push(condBusca(q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    // filtros dos títulos (sacados): situação (ativos/N/P/B/C/todos) e cobrança (sitcob).
    // Com filtro, só entram borderôs que têm ao menos um título que atende; os sacados listados seguem o mesmo filtro.
    // monta o filtro dos títulos numa lista de parâmetros (a principal e a da lista de sacados têm numeração própria)
    const sit = req.query.situacao || 'todos';
    const filtroTit = (prm) => {
      const w = [];
      if (sit === 'ativos') w.push(`t.situacao in ('N','P')`);
      else if (['N', 'P', 'B', 'C'].includes(sit)) { prm.push(sit); w.push(`t.situacao = $${prm.length}`); }
      if (/^\d+$/.test(String(req.query.sitcob || ''))) { prm.push(Number(req.query.sitcob)); w.push(`t.situacao_cobranca_id = $${prm.length}`); }
      return w;
    };
    const tw = filtroTit(p);
    const twSql = tw.length ? ' and ' + tw.join(' and ') : '';
    if (tw.length) where.push(`exists (select 1 from titulo t where t.bordero_id = b.id${twSql})`);
    const rows = (await query(
      `select b.id, b.numero, b.dt_movimentacao::text as dt_movimentacao, b.dt_digitacao::text as dt_digitacao, b.empresa_id, e.nome_fantasia as empresa,
              c.nome as cedente,
              coalesce(b.valor_titulos,0) as bruto, coalesce(b.valor_f_compra,0) as desagio,
              coalesce(b.valor_comissao,0) as advalorem,
              -- IOF adicional = 0,38% x (valor - fator - ad valorem), somado por título; base = IOF total - adicional
              (select coalesce(sum(round((coalesce(t.valor_titulo,0) - coalesce(t.valor_f_compra,0) - coalesce(t.valor_comissao,0)) * coalesce(b.perc_iof_adicional,0)/100.0, 2)),0)
                 from titulo t where t.bordero_id=b.id) as iof_adic,
              coalesce(b.valor_iof,0) as iof_total,
              coalesce(b.valor_despesa,0) as despesa,
              coalesce(b.valor_recompra,0) as recompra, coalesce(b.valor_recompra_juros,0) as recompra_juros,
              -- deságio concedido na recompra de título a vencer (gravado como juros negativo da recompra)
              (select coalesce(sum(-least(coalesce(bt.rec_juros,0) - coalesce(bt.jpend_pago,0), 0)),0) from baixa_titulo bt
                where bt.bordero_id=b.id and bt.origem='recompra' and bt.estornado=false) as rec_desagio,
              coalesce(b.valor_pendencias,0) as pendencias,
              -- pendências de DÍVIDA abatidas no borderô (juros de prorrogação e dívidas lançadas); adiantamento não entra
              (select coalesce(sum(coalesce(pd.valor_abatido, pd.valor)),0) from pendencia pd where pd.bordero_abatimento_id=b.id and pd.sentido='C'
                  and pd.tipo='D') as pend_juros,
              coalesce(b.valor_liquido,0) as liquido,
              (select count(*) from titulo t where t.bordero_id=b.id) as qtd_titulos,
              (select count(*) from titulo t where t.bordero_id=b.id${twSql}) as qtd_filtro,
              (select coalesce(sum(t.valor_titulo),0) from titulo t where t.bordero_id=b.id${twSql}) as valor_filtro
         from bordero b join empresa e on e.id=b.empresa_id left join pessoa c on c.id=b.cedente_id
        where ${where.join(' and ')}
        order by ${dcol} desc nulls last, b.id desc limit 3000`, p)).rows
      .map(r => {
        const iofAd = Number(r.iof_adic) || 0; const iofT = Number(r.iof_total) || 0;
        // valor_recompra_juros já vem líquido do deságio da recompra a vencer; separa os dois para mostrar
        // os juros/tarifas cheios em "Juros rec." e o deságio no bloco "Deságios concedidos"
        const recDes = Math.round((Number(r.rec_desagio) || 0) * 100) / 100;
        const recJurosBruto = Math.round(((Number(r.recompra_juros) || 0) + recDes) * 100) / 100;
        // receita do borderô: deságio + ad valorem + despesa + juros de recompra + pendências de dívida;
        // na NF (empresa 2) o IOF e o IOF adicional também ficam como receita (não é recolhido).
        // Deságios concedidos são descontados depois, no total (bloco próprio).
        const receita = (Number(r.desagio) || 0) + (Number(r.advalorem) || 0) + (Number(r.despesa) || 0)
          + recJurosBruto + (Number(r.pend_juros) || 0) + (Number(r.empresa_id) === 2 ? iofT : 0);
        return { ...r, iof_adic: iofAd, iof_base: Math.round((iofT - iofAd) * 100) / 100, iof_total: iofT, pend_juros: Number(r.pend_juros) || 0,
          recompra_juros: recJurosBruto, rec_desagio: recDes, receita: Math.round(receita * 100) / 100 };
      });
    // sacados (títulos) de cada borderô, com o mesmo filtro de situação/cobrança
    let titTrunc = false;
    if (req.query.sacados === '1' && rows.length) {
      // só os parâmetros que esta consulta usa (filtro dos títulos + ids); sobras como data/empresa davam erro
      const tp = []; const tw2 = filtroTit(tp); const tw2Sql = tw2.length ? ' and ' + tw2.join(' and ') : '';
      tp.push(rows.map(r => r.id));
      const tits = (await query(
        `select t.bordero_id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento, t.situacao,
                s.nome as sacado, sc.nome as situacao_cobranca
           from titulo t
           left join pessoa s on s.id = t.sacado_id
           left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
          where t.bordero_id = any($${tp.length}::bigint[])${tw2Sql}
          order by t.bordero_id, s.nome, t.dt_vencimento, t.id limit 20000`, tp)).rows;
      titTrunc = tits.length >= 20000;
      const porB = {};
      tits.forEach(t => { (porB[t.bordero_id] = porB[t.bordero_id] || []).push({ ...t, situacao_label: labelTitulo(t.situacao) }); });
      rows.forEach(r => { r.titulos = porB[r.id] || []; });
    }
    const t = rows.reduce((a, r) => {
      a.bruto += Number(r.bruto) || 0; a.desagio += Number(r.desagio) || 0; a.advalorem += Number(r.advalorem) || 0;
      a.iof_base += Number(r.iof_base) || 0; a.iof_adic += Number(r.iof_adic) || 0; a.iof_total += Number(r.iof_total) || 0;
      a.despesa += Number(r.despesa) || 0; a.recompra += Number(r.recompra) || 0; a.recompra_juros += Number(r.recompra_juros) || 0;
      a.pendencias += Number(r.pendencias) || 0; a.liquido += Number(r.liquido) || 0; a.qtd += Number(r.qtd_titulos) || 0;
      a.qtd_filtro += Number(r.qtd_filtro) || 0; a.valor_filtro += Number(r.valor_filtro) || 0; a.receita += r.receita; a.pend_juros += r.pend_juros;
      return a;
    }, { bruto: 0, desagio: 0, advalorem: 0, iof_base: 0, iof_adic: 0, iof_total: 0, despesa: 0, recompra: 0, recompra_juros: 0, pendencias: 0, liquido: 0, qtd: 0, qtd_filtro: 0, valor_filtro: 0, receita: 0, pend_juros: 0 });
    // recebimentos de pendência feitos pelo Resolver (fora de borderô), pela data do pagamento:
    // juros de atraso recebidos do cedente são receita; o principal só quando a pendência é Dívida.
    const pp = []; const pw = ['pb.estornado = false', `pe.sentido = 'C'`];
    if (req.query.empresa === '1' || req.query.empresa === '2') { pp.push(Number(req.query.empresa)); pw.push(`pe.empresa_id = $${pp.length}`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { pp.push(req.query.de); pw.push(`pb.dt_pagamento >= $${pp.length}::date`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { pp.push(req.query.ate); pw.push(`pb.dt_pagamento <= $${pp.length}::date`); }
    if (q) { const like = '%' + q + '%'; const dig = q.replace(/\D/g, ''); pp.push(like); let c = `c.nome ilike $${pp.length}`; if (dig) { pp.push('%' + dig + '%'); c += ` or regexp_replace(coalesce(c.cpf_cnpj,''),'\\D','','g') like $${pp.length}`; } pw.push('(' + c + ')'); }
    const pendRec = (await query(
      `select pb.id, pb.dt_pagamento::text as dt_pagamento, pe.empresa_id, e.nome_fantasia as empresa, c.nome as cedente,
              pe.tipo, pe.motivo, pb.principal, pb.juros,
              (pb.juros + case when pe.tipo = 'D' then pb.principal else 0 end) as receita
         from pendencia_baixa pb join pendencia pe on pe.id = pb.pendencia_id
         join empresa e on e.id = pe.empresa_id left join pessoa c on c.id = pe.cedente_id
        where ${pw.join(' and ')}
        order by pb.dt_pagamento desc, pb.id desc limit 3000`, pp)).rows
      .map(r => ({ ...r, principal: Number(r.principal) || 0, juros: Number(r.juros) || 0, receita: Number(r.receita) || 0 }));
    const recPend = pendRec.reduce((a, r) => a + r.receita, 0);
    // DESÁGIOS CONCEDIDOS (pedido do Leo, 10/12/2026): todo deságio dado diminui a receita.
    //  1) recompra de título a vencer nos borderôs listados (data = data do borderô);
    //  2) deságio na Baixa/Liquidação de título, pela data da baixa (mesmos filtros de empresa/período/cedente).
    const desag = [];
    if (rows.length) {
      const recD = (await query(
        `select bt.id, b.id as bordero_id, b.numero as bordero_numero, ${dcol}::text as dt, b.empresa_id, e.nome_fantasia as empresa,
                c.nome as cedente, s.nome as sacado, t.numero_doc,
                -least(coalesce(bt.rec_juros,0) - coalesce(bt.jpend_pago,0), 0) as valor
           from baixa_titulo bt join bordero b on b.id = bt.bordero_id join empresa e on e.id = b.empresa_id
           join titulo t on t.id = bt.titulo_id left join pessoa c on c.id = b.cedente_id left join pessoa s on s.id = t.sacado_id
          where bt.bordero_id = any($1::bigint[]) and bt.origem = 'recompra' and bt.estornado = false
            and coalesce(bt.rec_juros,0) - coalesce(bt.jpend_pago,0) < 0
          order by ${dcol} desc, bt.id`, [rows.map(r => r.id)])).rows;
      recD.forEach(r => desag.push({ origem: 'recompra', dt: r.dt, empresa_id: r.empresa_id, empresa: r.empresa, cedente: r.cedente,
        sacado: r.sacado, numero_doc: r.numero_doc, bordero_numero: r.bordero_numero, valor: Number(r.valor) || 0 }));
    }
    {
      const dp = []; const dw = ['bt.estornado = false', 'coalesce(bt.desagio,0) > 0'];
      if (req.query.empresa === '1' || req.query.empresa === '2') { dp.push(Number(req.query.empresa)); dw.push(`b.empresa_id = $${dp.length}`); }
      if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { dp.push(req.query.de); dw.push(`bt.dt_baixa >= $${dp.length}::date`); }
      if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { dp.push(req.query.ate); dw.push(`bt.dt_baixa <= $${dp.length}::date`); }
      if (q) dw.push(condBusca(q, dp, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
      const bxD = (await query(
        `select bt.dt_baixa::text as dt, b.empresa_id, e.nome_fantasia as empresa, b.numero as bordero_numero,
                c.nome as cedente, s.nome as sacado, t.numero_doc, bt.desagio as valor
           from baixa_titulo bt join titulo t on t.id = bt.titulo_id join bordero b on b.id = t.bordero_id
           join empresa e on e.id = b.empresa_id left join pessoa c on c.id = b.cedente_id left join pessoa s on s.id = t.sacado_id
          where ${dw.join(' and ')}
          order by bt.dt_baixa desc, bt.id desc limit 3000`, dp)).rows;
      bxD.forEach(r => desag.push({ origem: 'baixa', dt: r.dt, empresa_id: r.empresa_id, empresa: r.empresa, cedente: r.cedente,
        sacado: r.sacado, numero_doc: r.numero_doc, bordero_numero: r.bordero_numero, valor: Number(r.valor) || 0 }));
    }
    desag.sort((a, b) => String(b.dt || '').localeCompare(String(a.dt || '')));
    const totDesag = Math.round(desag.reduce((a, r) => a + r.valor, 0) * 100) / 100;
    const receitaBruta = Math.round((t.receita + recPend) * 100) / 100;
    const receita = Math.round((receitaBruta - totDesag) * 100) / 100;
    res.json({ borderos: rows, pendencias_recebidas: pendRec, desagios: desag, resumo: { receita_bruta: receitaBruta, desagios: totDesag, qtd: rows.length, qtd_titulos: t.qtd, bruto: t.bruto, desagio: t.desagio, advalorem: t.advalorem, iof_base: t.iof_base, iof_adic: t.iof_adic, iof_total: t.iof_total, despesa: t.despesa, recompra: t.recompra, recompra_juros: t.recompra_juros, pendencias: t.pendencias, liquido: t.liquido, receita, pend_juros: t.pend_juros, qtd_filtro: t.qtd_filtro, valor_filtro: t.valor_filtro, filtrado: tw.length > 0, truncado: rows.length >= 3000, titulos_truncado: titTrunc } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/financeiro-sacado -> relação por título do que o sacado deve (foco no sacado).
//   Juros de atualização são calculados no cliente (taxa editável). Filtros: empresa, sacado (q),
//   cedente (cedente opcional, vazio = todos), situação (ativos/N/P/B/C/todos), cobrança (sitcob),
//   período por vencimento (padrão) ou emissão (por=emissao), de/ate.
router.get('/relatorios/financeiro-sacado', exigeLogin, async (req, res) => {
  try {
    const where = []; const p = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); where.push(`b.empresa_id = $${p.length}`); }
    // sacado em foco (q)
    const q = String(req.query.q || '').trim();
    if (q) where.push(condBusca(q, p, { nomes: ['s.nome'], docs: ['s.cpf_cnpj'] }));
    // cedente opcional (nome ou cnpj); vazio = todos
    const ced = String(req.query.cedente || '').trim();
    if (ced) where.push(condBusca(ced, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    const sit = req.query.situacao || 'ativos';
    if (sit === 'ativos') where.push(`t.situacao in ('N','P')`);
    else if (['N', 'P', 'B', 'C'].includes(sit)) { p.push(sit); where.push(`t.situacao = $${p.length}`); }
    if (req.query.sitcob) { p.push(Number(req.query.sitcob)); where.push(`t.situacao_cobranca_id = $${p.length}`); }
    const dcol = req.query.por === 'emissao' ? 't.dt_digitacao' : 't.dt_vencimento';
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { p.push(req.query.de); where.push(`${dcol} >= $${p.length}::date`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { p.push(req.query.ate); where.push(`${dcol} <= $${p.length}::date`); }
    const wsql = where.length ? 'where ' + where.join(' and ') : '';
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento, t.dt_digitacao::text as dt_emissao,
              t.situacao, greatest(current_date - t.dt_vencimento, 0) as dias_atraso,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_devedor,
              (t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005) as parcial,
              (select max(bt.dt_baixa)::text from baixa_titulo bt where bt.titulo_id = t.id and bt.estornado = false) as ult_baixa,
              b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa,
              c.nome as cedente, coalesce(c.taxa_juros,0) as cedente_juros,
              s.nome as sacado, s.cpf_cnpj as sacado_doc, td.descricao as tipo_doc,
              sc.nome as situacao_cobranca
         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa c on c.id = b.cedente_id
         left join pessoa s on s.id = t.sacado_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
         ${wsql}
         order by s.nome, t.dt_vencimento, t.id
         limit 3000`, p)).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));
    // taxa de juros sugerida (padrão): a mais comum entre os cedentes do resultado
    const freq = {};
    rows.forEach(r => { const j = Number(r.cedente_juros) || 0; if (j > 0) freq[j] = (freq[j] || 0) + 1; });
    let sugerida = 0, best = 0;
    Object.keys(freq).forEach(k => { if (freq[k] > best) { best = freq[k]; sugerida = Number(k); } });
    const totalOriginal = rows.reduce((a, r) => a + (Number(r.valor_titulo) || 0), 0);
    res.json({ titulos: rows, taxa_juros_sugerida: sugerida, resumo: { qtd: rows.length, valor_original: totalOriginal, truncado: rows.length >= 3000 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/agentes -> agentes e comissões (módulo básico, pronto p/ uso).
//   Soma os borderôs atribuídos a cada agente (bordero.agente_id) e calcula a comissão.
router.get('/relatorios/agentes', exigeLogin, async (req, res) => {
  try {
    const where = ['coalesce(b.simulacao,false)=false', `b.situacao <> 'C'`]; const p = [];
    if (req.query.empresa === '1' || req.query.empresa === '2') { p.push(Number(req.query.empresa)); where.push(`b.empresa_id = $${p.length}`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '')) { p.push(req.query.de); where.push(`b.dt_movimentacao >= $${p.length}::date`); }
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '')) { p.push(req.query.ate); where.push(`b.dt_movimentacao <= $${p.length}::date`); }
    const rows = (await query(
      `select a.id, a.nome, a.cpf_cnpj, coalesce(a.perc_comissao,0) as perc_comissao, a.ativo,
              count(b.id) as qtd_borderos,
              coalesce(sum(b.valor_titulos),0) as volume,
              round(coalesce(sum(b.valor_titulos),0) * coalesce(a.perc_comissao,0) / 100.0, 2) as comissao
         from agente a
         left join bordero b on b.agente_id = a.id and ${where.join(' and ')}
        group by a.id
        order by a.ativo desc, comissao desc, a.nome limit 3000`, p)).rows;
    const tot = rows.reduce((a, r) => { a.volume += Number(r.volume) || 0; a.comissao += Number(r.comissao) || 0; return a; }, { volume: 0, comissao: 0 });
    res.json({ agentes: rows, resumo: { qtd: rows.length, volume: tot.volume, comissao: tot.comissao } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /relatorios/carta-dados/:id -> dados do cedente + títulos em aberto p/ gerar cartas (cessão, confissão, endosso)
router.get('/relatorios/carta-dados/:id', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const c = (await query(
      `select p.id, p.nome, p.nome_fantasia, p.cpf_cnpj, p.pessoa_fisica, p.endereco, p.cep, p.cidade, p.uf,
              p.capital_social, p.percentual_cotas,
              p.nacionalidade, p.estado_civil, p.profissao, p.naturalidade, p.rg, to_char(p.dt_nascimento, 'DD/MM/YYYY') as nascimento,
              coalesce(rf.nome, p.resp_financeiro_nome) as resp_financeiro_nome,
              coalesce(rf.cpf_cnpj, p.resp_financeiro_cpf) as resp_financeiro_cpf,
              coalesce(fi.nome, p.fiador_nome) as fiador_nome,
              coalesce(fi.cpf_cnpj, p.fiador_cpf) as fiador_cpf,
              rf.nacionalidade as resp_financeiro_nacionalidade, rf.estado_civil as resp_financeiro_estado_civil,
              rf.profissao as resp_financeiro_profissao, rf.naturalidade as resp_financeiro_naturalidade, rf.rg as resp_financeiro_rg,
              to_char(rf.dt_nascimento, 'DD/MM/YYYY') as resp_financeiro_nascimento,
              fi.nacionalidade as fiador_nacionalidade, fi.estado_civil as fiador_estado_civil,
              fi.profissao as fiador_profissao, fi.naturalidade as fiador_naturalidade, fi.rg as fiador_rg,
              to_char(fi.dt_nascimento, 'DD/MM/YYYY') as fiador_nascimento
         from pessoa p
         left join pessoa rf on rf.id = p.resp_financeiro_id
         left join pessoa fi on fi.id = p.fiador_id
        where p.id=$1 and p.eh_cedente`, [id])).rows[0];
    if (!c) return res.status(404).json({ error: 'Cedente não encontrado' });
    const emp = (await query(`select nome_fantasia, razao_social, cnpj, endereco, bairro, cidade, uf, cep from empresa where oficial = true order by id limit 1`)).rows[0] || {};
    const titulos = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento::text as dt_vencimento, t.situacao,
              s.nome as sacado, s.cpf_cnpj as sacado_doc, b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa, td.descricao as tipo_doc
         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa s on s.id = t.sacado_id
         left join tipo_documento td on td.id = t.tipo_doc_id
        where b.cedente_id = $1 and t.situacao in ('N','P')
        order by t.dt_vencimento, t.id limit 500`, [id])).rows;
    const total_aberto = titulos.reduce((a, t) => a + Number(t.valor_titulo || 0), 0);
    res.json({ cedente: c, empresa: { nome: emp.nome_fantasia || 'Negocial', razao_social: emp.razao_social || '', pix: emp.cnpj || '', cnpj: emp.cnpj || '', endereco: emp.endereco || '', bairro: emp.bairro || '', cidade: emp.cidade || '', uf: emp.uf || '', cep: emp.cep || '' }, titulos, total_aberto });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// Filtros da Consulta de títulos (usados na busca e na mudança de cobrança em lote)
// Busca pelo número do título (pedido do Leo 17/12/2026): SÓ o número exato, nada de números
// "parecidos". Normalizado como na trava de duplicidade (maiúsculo, só letras/dígitos, sem zeros à
// esquerda): "003540", "3.540" e "3540" são o mesmo. Sem letra no fim, traz também as parcelas
// (3540 -> 3540, 3540-A, 3540-B); com letra (3540-A / 3540a) traz só aquela parcela.
// Usa o índice titulo_num_doc_norm_idx (migração 082); antes era um "contém" que lia a tabela inteira.
const NUM_TIT_SQL = NUM_DOC_NORM_SQL;
function numTitNorm(v) {
  return numDocNorm(v).slice(0, 30);
}
// condição SQL do número exato (+ parcelas quando o número digitado termina em dígito)
function numTitCond(num, p) {
  if (/[A-Z]$/.test(num)) { p.push(num); return `${NUM_TIT_SQL} = $${p.length}`; }
  p.push(num + '%'); const i = p.length;
  p.push('^' + num + '[A-Z]*$');
  return `(${NUM_TIT_SQL} like $${i} and ${NUM_TIT_SQL} ~ $${p.length})`;
}
function filtroConsulta(qs) {
  const req = { query: qs || {} };
  const q = String(req.query.q || '').trim();
  const por = req.query.por === 'sacado' ? 'sacado' : 'cedente';
  const sit = req.query.situacao ? String(req.query.situacao) : null; // ciclo: N/P/B/C/aberto
  const sitcob = req.query.sitcob ? Number(req.query.sitcob) : null;   // situação de cobrança (id)
  const incluirEsc = req.query.incluir_escondidos === '1';
  const empresa = req.query.empresa ? Number(req.query.empresa) : null; // 1 Negocial, 2 NF
  const where = [];
  const p = [];
  if (empresa) { p.push(empresa); where.push(`b.empresa_id = $${p.length}`); }
  const pid = /^\d+$/.test(String(req.query.pid || '')) ? Number(req.query.pid) : null; // pessoa escolhida na lista de sugestões
  if (pid) {
    p.push(pid); where.push(por === 'sacado' ? `t.sacado_id = $${p.length}` : `b.cedente_id = $${p.length}`);
  } else if (q) {
    const alvo = por === 'sacado' ? 's' : 'c';
    where.push(condBusca(q, p, { nomes: [`${alvo}.nome`, `${alvo}.nome_fantasia`], docs: [`${alvo}.cpf_cnpj`] }));
  }
  // filtros SEPARADOS de cedente e de sacado (Baixa, Prorrogação, Consulta — pedido do Leo 08/12/2026):
  // cpid/spid = pessoa escolhida na lista; cq/sq = texto digitado sem escolher da lista. Combinam entre si.
  const cpid = /^\d+$/.test(String(req.query.cpid || '')) ? Number(req.query.cpid) : null;
  const spid = /^\d+$/.test(String(req.query.spid || '')) ? Number(req.query.spid) : null;
  const cq = String(req.query.cq || '').trim(), sq = String(req.query.sq || '').trim();
  if (cpid) { p.push(cpid); where.push(`b.cedente_id = $${p.length}`); }
  else if (cq) where.push(condBusca(cq, p, { nomes: ['c.nome', 'c.nome_fantasia'], docs: ['c.cpf_cnpj'] }));
  if (spid) { p.push(spid); where.push(`t.sacado_id = $${p.length}`); }
  else if (sq) where.push(condBusca(sq, p, { nomes: ['s.nome', 's.nome_fantasia'], docs: ['s.cpf_cnpj'] }));
  // situação do título (ciclo) e situação de cobrança podem combinar
  if (sit === 'aberto') where.push(`t.situacao in ('N','P')`);
  else if (sit) { p.push(sit); where.push(`t.situacao = $${p.length}`); }
  if (sitcob) { p.push(sitcob); where.push(`t.situacao_cobranca_id = $${p.length}`); }
  // período por vencimento (de/até)
  const deV = /^\d{4}-\d{2}-\d{2}$/.test(req.query.de || '') ? req.query.de : null;
  const ateV = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ate || '') ? req.query.ate : null;
  if (deV) { p.push(deV); where.push(`t.dt_vencimento >= $${p.length}::date`); }
  if (ateV) { p.push(ateV); where.push(`t.dt_vencimento <= $${p.length}::date`); }
  // período por data de baixa/pagamento (deb/ateb)
  const deB = /^\d{4}-\d{2}-\d{2}$/.test(req.query.deb || '') ? req.query.deb : null;
  const ateB = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ateb || '') ? req.query.ateb : null;
  if (deB) { p.push(deB); where.push(`t.dt_baixa >= $${p.length}::date`); }
  if (ateB) { p.push(ateB); where.push(`t.dt_baixa <= $${p.length}::date`); }
  // faixa de valor do título (vmin/vmax, qualquer um pode faltar)
  const vmin = req.query.vmin != null && req.query.vmin !== '' && isFinite(Number(req.query.vmin)) ? Number(req.query.vmin) : null;
  const vmax = req.query.vmax != null && req.query.vmax !== '' && isFinite(Number(req.query.vmax)) ? Number(req.query.vmax) : null;
  if (vmin != null) { p.push(vmin); where.push(`t.valor_titulo >= $${p.length}`); }
  if (vmax != null) { p.push(vmax); where.push(`t.valor_titulo <= $${p.length}`); }
  // número do título (nº documento): exato, sem ligar para traço/ponto/zeros à esquerda/maiúscula
  const num = numTitNorm(req.query.num);
  if (num) where.push(numTitCond(num, p));
  // filtro por número de borderô
  if (req.query.bordero) {
    const bnum = parseInt(String(req.query.bordero).replace(/\D/g, ''), 10);
    if (!isNaN(bnum)) { p.push(bnum); where.push(`b.numero = $${p.length}`); }
  }
  // só títulos com baixa parcial (em aberto mas com valor já recebido)
  if (req.query.parcial === '1') where.push(`t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005`);
  // por padrão esconde as cobranças "esconde" (irrecuperáveis): só aparecem se pedir aquela
  // cobrança (sitcob) ou incluir_escondidos=1. Assim não aparecem em Prorrogação/Baixa.
  if (!incluirEsc && !sitcob) where.push(`coalesce(sc.esconde,false) = false`);
  return { where, p };
}

// GET /titulos/consulta?q=&por=cedente|sacado&situacao= -> títulos das DUAS empresas juntas
router.get('/titulos/consulta', async (req, res) => {
  try {
    const { where, p } = filtroConsulta(req.query);
    const wsql = where.length ? 'where ' + where.join(' and ') : '';
    const fromSql = `         from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa c on c.id = b.cedente_id
         left join pessoa s on s.id = t.sacado_id
         left join tipo_documento td on td.id = t.tipo_doc_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
         ${wsql}
`;
    const rows = (await query(
      `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento, t.situacao, t.dt_baixa, t.valor_baixa,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo_devedor,
              (t.situacao in ('N','P') and coalesce(t.valor_baixa,0) > 0 and coalesce(t.saldo_devedor,t.valor_titulo) < t.valor_titulo - 0.005) as parcial,
              t.situacao_cobranca_id, sc.nome as situacao_cobranca, t.nosso_numero,
              (t.id in (select unnest(ac.titulo_ids) from aviso_cessao ac)) as avisado, -- 1 leitura só (antes: 1 por linha)
              (select json_build_object('quando', ac.dt_envio, 'para', ac.email_para, 'canal', ac.canal)
                 from aviso_cessao ac where ac.canal = 'email' and t.id = any(ac.titulo_ids)
                order by ac.dt_envio desc limit 1) as aviso_email,
              b.id as bordero_id, b.numero as bordero_numero, b.empresa_id, e.nome_fantasia as empresa,
              b.perc_desagio, c.taxa_juros as ced_taxa_juros,
              (select max(bt.dt_baixa)::text from baixa_titulo bt where bt.titulo_id = t.id and bt.estornado = false) as ult_baixa_dt,
              (case when t.situacao in ('N','P') then ${JPEND_SQL('t')} else 0 end) as juros_pendentes,
              c.nome as cedente, s.nome as sacado, td.descricao as tipo_doc, t.tipo_doc_id,
              t.alinea_devolucao, t.dt_devolucao::text as dt_devolucao,
              (select a.status from alinea_cheque a where a.codigo = t.alinea_devolucao) as alinea_status,
              coalesce(t.dt_venc_original, t.dt_vencimento)::text as venc_original,
              t.dt_prorrogacao::text as dt_prorrogacao, t.recompra_bordero_id, t.cobranca_retorno, t.baixa_pagante
${fromSql}         ${req.query.ordem === 'recente' ? 'order by t.dt_baixa desc nulls last, b.numero desc, t.id desc' : 'order by t.dt_vencimento nulls last, t.id'}
         limit 300`, p
    )).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));
    // somatório de TODOS os filtrados (não só os 300 mostrados), separado por empresa
    let soma;
    if (req.query.soma === '1') {
      soma = (await query(
        `select b.empresa_id, e.nome_fantasia as empresa, count(*)::int as qtd,
                coalesce(sum(t.valor_titulo),0) as valor, coalesce(sum(coalesce(t.saldo_devedor, t.valor_titulo)),0) as saldo
         ${fromSql} group by b.empresa_id, e.nome_fantasia order by b.empresa_id`, p)).rows;
    }
    // Busca pelo número: avisa dos títulos com esse número que os OUTROS filtros esconderam
    // (outra empresa, baixado, outra cobrança, fora do período, outro cedente...)
    let fora;
    const num = numTitNorm(req.query.num);
    if (num) {
      const ids = rows.map(r => r.id);
      const pf = [ids];
      const condNum = numTitCond(num, pf);
      fora = (await query(
        `select t.id, t.numero_doc, t.valor_titulo, t.dt_vencimento, t.situacao, b.numero as bordero_numero,
                b.empresa_id, e.nome_fantasia as empresa, sc.nome as situacao_cobranca, coalesce(sc.esconde,false) as esconde,
                c.nome as cedente, s.nome as sacado
           from titulo t
           join bordero b on b.id = t.bordero_id
           join empresa e on e.id = b.empresa_id
           left join pessoa c on c.id = b.cedente_id
           left join pessoa s on s.id = t.sacado_id
           left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
          where ${condNum} and not (t.id = any($1::int[]))
            and coalesce(b.simulacao,false) = false
          order by t.dt_vencimento desc nulls last, t.id desc
          limit 30`, pf)).rows.map(r => ({ ...r, situacao_label: labelTitulo(r.situacao) }));
    }
    if (req.query.hist === '1' && rows.length) await anexarHistorico(rows);
    res.json({ titulos: rows, soma, fora });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// Histórico do título (Consulta de títulos, pedido do Leo 15/12/2026): cada acontecimento vira uma
// sigla num círculo colorido (cores/nomes da legenda ficam no front, HIST_LEG). Lê tudo em poucas
// consultas para os títulos da página (até 300), não uma por linha.
// Siglas da situação de cobrança (o nome é editável em UTILITÁRIOS; nome novo vira as iniciais).
function siglaCobranca(nome) {
  const n = String(nome || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  if (!n || /em carteira/.test(n)) return null;
  if (/retirad.*serasa/.test(n)) return 'RS';
  if (/serasa|negativ/.test(n)) return 'S';
  if (/cheque.*devolv/.test(n)) return 'CD';
  if (/reapresent/.test(n)) return 'CR';
  if (/cartorio|protest/.test(n)) return 'CT';
  if (/acordo.*financ/.test(n)) return 'AF';
  if (/acordo.*jurid/.test(n)) return 'AJ';
  if (/irrecuper/.test(n)) return 'IR';
  return 'X:' + String(nome).trim();
}
async function anexarHistorico(rows) {
  const ids = rows.map(r => Number(r.id));
  const [bx, cob, chq, pend, env] = await Promise.all([
    query(`select titulo_id, dt_baixa::text as dt, tipo, origem, pagante from baixa_titulo
            where titulo_id = any($1::bigint[]) and estornado = false order by dt_baixa, id`, [ids]),
    query(`select h.titulo_id, h.dt::date::text as dt, h.origem, sc.nome from titulo_cobranca_hist h
             join situacao_cobranca sc on sc.id = h.situacao_cobranca_id
            where h.titulo_id = any($1::bigint[]) order by h.dt, h.id`, [ids]).catch(() => ({ rows: [] })),
    query(`select titulo_id, dt_devolucao::text as dt, alinea, status from cheque_devolucao
            where titulo_id = any($1::bigint[]) order by dt_devolucao, id`, [ids]).catch(() => ({ rows: [] })),
    query(`select titulo_id, dt_criacao::date::text as dt, motivo, baixa_titulo_id from pendencia
            where titulo_id = any($1::bigint[]) and (motivo like 'Prorrogação do título%' or baixa_titulo_id is not null)
            order by id`, [ids]).catch(() => ({ rows: [] })),
    query(`select x.tid as titulo_id, ce.dt_envio::date::text as dt from cobranca_envio ce, unnest(ce.titulo_ids) x(tid)
            where x.tid = any($1::bigint[]) order by ce.dt_envio`, [ids]).catch(() => ({ rows: [] })),
  ]);
  const H = {};
  // add: guarda a 1ª vez de cada sigla e conta as repetições (ex.: prorrogado 2 vezes)
  const add = (tid, sigla, dt, det) => {
    const h = H[tid] || (H[tid] = []);
    const x = h.find(e => e.s === sigla);
    if (x) { x.q++; if (dt) { if (!x.d || dt < x.d) x.d = dt; if (!x.u || dt > x.u) x.u = dt; } if (det && !x.t) x.t = det; return; }
    h.push({ s: sigla, d: dt || null, u: dt || null, q: 1, t: det || null });
  };
  for (const b of bx.rows) {
    if (b.origem === 'recompra') add(b.titulo_id, 'RC', b.dt);
    else if (b.origem === 'juros') add(b.titulo_id, 'BJ', b.dt);
    else if (b.tipo === 'parcial') add(b.titulo_id, 'BP', b.dt);
    if (b.origem === 'baixa' && b.pagante === 'cedente') add(b.titulo_id, 'PC', b.dt);
  }
  for (const p of pend.rows) {
    if (/^Prorrogação do título/.test(p.motivo || '')) add(p.titulo_id, 'P', p.dt);
    else if (p.baixa_titulo_id) add(p.titulo_id, 'PD', p.dt);
  }
  for (const c of chq.rows) add(c.titulo_id, 'CD', c.dt, c.alinea ? 'alínea ' + c.alinea + (c.status ? ' – ' + c.status : '') : null);
  const comDev = new Set(chq.rows.map(c => String(c.titulo_id)));
  for (const c of cob.rows) {
    const sg = siglaCobranca(c.nome); if (!sg) continue;
    if (sg === 'CD' && comDev.has(String(c.titulo_id))) continue; // a devolução já entrou pela tabela de devoluções
    const dt = c.origem === 'migração' ? null : c.dt;
    if (sg === 'RS') add(c.titulo_id, 'S', null);
    if (sg.startsWith('X:')) add(c.titulo_id, 'X', dt, sg.slice(2)); else add(c.titulo_id, sg, dt);
  }
  for (const e of env.rows) add(e.titulo_id, 'CB', e.dt);
  for (const r of rows) {
    const tid = r.id;
    const dBaixa = r.dt_baixa instanceof Date ? r.dt_baixa.toLocaleDateString('sv-SE', { timeZone: 'America/Bahia' })
      : (r.dt_baixa ? String(r.dt_baixa).slice(0, 10) : null);
    const dVenc = r.dt_vencimento instanceof Date ? r.dt_vencimento.toLocaleDateString('sv-SE', { timeZone: 'America/Bahia' })
      : String(r.dt_vencimento || '').slice(0, 10);
    // sinais que estão no próprio título (dados vindos da Cuper ou anteriores ao histórico)
    if ((r.situacao === 'P' || (r.dt_prorrogacao && r.venc_original && r.venc_original < dVenc)) &&
        !(H[tid] || []).some(e => e.s === 'P')) add(tid, 'P', null);
    if (r.recompra_bordero_id && !(H[tid] || []).some(e => e.s === 'RC')) add(tid, 'RC', dBaixa);
    if (r.alinea_devolucao && !(H[tid] || []).some(e => e.s === 'CD')) add(tid, 'CD', r.dt_devolucao || null);
    if (r.parcial && !(H[tid] || []).some(e => e.s === 'BP')) add(tid, 'BP', r.ult_baixa_dt || null);
    if (r.situacao === 'B' && r.cobranca_retorno) add(tid, 'BB', dBaixa);
    const sgAtual = siglaCobranca(r.situacao_cobranca);
    if (sgAtual && !(H[tid] || []).some(e => e.s === (sgAtual.startsWith('X:') ? 'X' : sgAtual))) {
      if (sgAtual === 'RS' && !(H[tid] || []).some(e => e.s === 'S')) add(tid, 'S', null);
      if (sgAtual.startsWith('X:')) add(tid, 'X', null, sgAtual.slice(2)); else add(tid, sgAtual, null);
    }
    r.historico = H[tid] || [];
  }
}

// POST /titulos/:id/prorrogar {dt_vencimento} -> novo vencimento + pendência do cedente (dentro da empresa do título).
// Regra do Leo (24/12/2026): NÃO mexe no prazo, nas taxas nem no líquido do título e do borderô. O borderô
// é gravado uma vez; a prorrogação só gera o crédito a receber (pendência).
router.post('/titulos/:id/prorrogar', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const novo = req.body.dt_vencimento;
    if (!novo) return res.status(400).json({ error: 'Informe o novo vencimento' });
    const t = (await query(
      `select t.*, t.dt_vencimento::text as venc_atual, b.dt_movimentacao::text as base_mov,
              b.empresa_id, b.cedente_id, b.perc_desagio, b.perc_comissao, b.perc_iof,
              coalesce(b.perc_iof_adicional,0.38) as perc_iof_adicional,
              coalesce(t.saldo_devedor, t.valor_titulo) as saldo, coalesce(t.valor_baixa,0) as vb,
              (select max(dt_baixa)::text from baixa_titulo bt where bt.titulo_id=t.id and bt.estornado=false) as ult_baixa,
              (select max(dt_baixa)::text from baixa_titulo bt where bt.titulo_id=t.id and bt.estornado=false and bt.origem='juros') as ult_juros,
              ${JPEND_SQL('t')} as juros_pendentes
         from titulo t join bordero b on b.id=t.bordero_id where t.id=$1`, [id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    // taxa de juros da prorrogação: usa a do borderô, mas pode ser alterada só para esta prorrogação
    let juros = Number(t.perc_desagio) || 0;
    if (req.body.perc_desagio !== undefined && req.body.perc_desagio !== null && req.body.perc_desagio !== '') {
      const j = Number(req.body.perc_desagio);
      if (!isFinite(j) || j < 0) return res.status(400).json({ error: 'Taxa de juros inválida' });
      juros = j;
    }
    // título baixado parcialmente: juros sobre o SALDO e a partir da data da última baixa
    const parcial = Number(t.vb) > 0 && Number(t.saldo) < Number(t.valor_titulo) - 0.005;
    const baseValor = parcial ? Number(t.saldo) : Number(t.valor_titulo);
    const baseData = (parcial && t.ult_baixa) ? t.ult_baixa : t.base_mov;
    // Regra do Leo (09/12): na prorrogação NÃO entra float nem ajuste de dia útil — juros em dias
    // corridos, do dia seguinte ao vencimento atual até a nova data. Vencimento atual em fim de semana/
    // feriado conta a partir do próximo dia útil (05/12 sáb -> 07/12; até 09/12 = 2 dias).
    let dias = Number(t.qtd_dias) || 0;
    if (baseData) dias = diasEntre(baseData, new Date(String(novo).slice(0, 10) + 'T00:00:00'));
    const liqAntigo = Number(t.valor_liquido) || 0;
    // Operação sem IOF (os dois zerados no borderô): a prorrogação também não cobra. Só o IOF anual em 0
    // pode ser borderô migrado da Cuper sem a taxa preenchida: continua usando o padrão.
    const pIofPror = Number(t.perc_iof) || (t.perc_iof != null && Number(t.perc_iof_adicional) === 0 ? 0 : 1.88);
    const calc = j => calcTitulo(baseValor, dias, j, t.perc_comissao, pIofPror, t.perc_iof_adicional, Number(t.valor_despesa) || 0);
    const r2 = v => Math.round(v * 100) / 100;
    // Depois de uma baixa de juros (após o vencimento), os juros até aquela data já foram tratados:
    // a prorrogação cobra só da data da baixa de juros até o novo vencimento.
    const venc0 = String(t.venc_atual || '').slice(0, 10);
    const desdeJuros = (!parcial && t.ult_juros && t.base_mov && t.ult_juros > venc0) ? t.ult_juros : null;
    // Referência = o MESMO cálculo (mesma base e taxa) até o vencimento atual, sem float. Antes comparava
    // com o líquido gravado no borderô: em títulos migrados da Cuper ele inclui o float do cheque, então
    // numa prorrogação curta os juros davam zero.
    let diasRef = null;
    if (desdeJuros) diasRef = diasEntre(t.base_mov, new Date(desdeJuros + 'T00:00:00'));
    else if (baseData && venc0) diasRef = Math.max(0, diasEntre(baseData, vencEfetivo(venc0, 0))); // venc em fim de semana/feriado conta do próximo dia útil (sem float)
    if (diasRef != null && diasRef > dias) diasRef = dias;
    const liqRef = j => diasRef != null
      ? calcTitulo(baseValor, diasRef, j, t.perc_comissao, pIofPror, t.perc_iof_adicional, Number(t.valor_despesa) || 0).liquido
      : liqAntigo;
    // Juros da prorrogação = só os dias entre o vencimento atual e a nova data, calculados sobre o valor
    // a partir de ZERO (não capitalizados desde a data do borderô). Antes a conta era "líquido até o
    // vencimento atual − líquido até a nova data", ambos desde o borderô: num título prorrogado desde 2024
    // os ~700 dias de juros compostos multiplicavam os juros do mês novo (deu mais de R$ 2.000).
    const diasJuros = diasRef != null ? Math.max(0, dias - diasRef) : null;
    const custo = j => !(j > 0) ? 0 : diasJuros != null
      ? r2(calcTitulo(baseValor, 0, j, 0, pIofPror, t.perc_iof_adicional, 0).liquido
           - calcTitulo(baseValor, diasJuros, j, 0, pIofPror, t.perc_iof_adicional, 0).liquido)
      : r2(liqRef(j) - calc(j).liquido); // juros que vão para a pendência
    // Valor dos juros digitado em R$: acha a taxa que dá esse valor (a taxa se ajusta ao valor)
    let jurosValor = null;
    const jvIn = req.body.juros_valor;
    if (jvIn !== undefined && jvIn !== null && jvIn !== '') {
      jurosValor = r2(Number(jvIn));
      if (!isFinite(jurosValor) || jurosValor < 0) return res.status(400).json({ error: 'Valor dos juros inválido' });
      if (custo(0) >= jurosValor) juros = 0;
      else {
        let lo = 0, hi = 10;
        while (custo(hi) < jurosValor && hi < 10000) hi *= 2;
        for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (custo(m) < jurosValor) lo = m; else hi = m; }
        juros = Math.round(hi * 10000) / 10000;
      }
    }
    // Tarifa do título: somada à pendência. Sugestão = tarifa do cedente para o tipo do documento
    let tarifaSug = 0;
    try {
      const ced = (await query(`select coalesce(taxa_despesa,0) as d from pessoa where id=$1`, [t.cedente_id])).rows[0];
      tarifaSug = Number(ced && ced.d) || 0;
      const pt = (await query(`select taxa_despesa from pessoa_taxa_tipo where pessoa_id=$1 and tipo_doc_id=$2`, [t.cedente_id, t.tipo_doc_id])).rows[0];
      if (pt && pt.taxa_despesa != null) tarifaSug = Number(pt.taxa_despesa) || 0;
    } catch (e) { /* tabela por tipo pode não existir */ }
    // Regra do Leo (15/12): juros zerados (valor R$ 0 ou taxa 0) = não cobrar NADA do cedente nesta
    // prorrogação. Sem juros, sem tarifa (a não ser que ele digite uma), e os juros pendentes de baixa de
    // juros anterior não são levados para a pendência (continuam no título como estavam).
    const semJuros = req.body.sem_juros === true || req.body.sem_juros === 1 || req.body.sem_juros === '1'
      || jurosValor === 0 || (req.body.perc_desagio !== undefined && req.body.perc_desagio !== null && req.body.perc_desagio !== '' && juros === 0);
    if (semJuros) { juros = 0; jurosValor = 0; }
    let tarifa = semJuros ? 0 : tarifaSug;
    if (req.body.tarifa !== undefined && req.body.tarifa !== null && req.body.tarifa !== '') {
      tarifa = r2(Number(req.body.tarifa));
      if (!isFinite(tarifa) || tarifa < 0) return res.status(400).json({ error: 'Tarifa inválida' });
    }
    const diffCalc = Math.max(0, custo(juros));
    const jurosPend = jurosValor != null ? jurosValor : diffCalc;
    // juros pendentes de baixa de juros anterior: vão junto para a pendência da prorrogação
    const jpendTit = semJuros ? 0 : r2(t.juros_pendentes);
    // só simulação: mostra na tela os juros em R$ antes de gravar
    if (req.body.simular) {
      return res.json({ ok: true, simulacao: true, taxa: juros, dias, dias_juros: diasJuros, base: baseValor, parcial, juros_valor: jurosPend,
        tarifa_sugerida: tarifaSug, tarifa, sem_juros: semJuros, juros_pendentes: r2(t.juros_pendentes), desde_juros: desdeJuros, total: r2(jurosPend + tarifa + jpendTit) });
    }
    await query(
      `update titulo set dt_vencimento=$1::date, dt_prorrogacao=$2::date, situacao='P',
         dt_venc_original=coalesce(dt_venc_original, $2::date) where id=$3`,
      [novo, t.venc_atual, id]);
    // Instrução bancária: se o título já tem boleto registrado no banco, a prorrogação vira
    // uma instrução de alteração de vencimento (06) a enviar na próxima remessa.
    await criarInstrucao(query, { titulo_id: id, ocorrencia: '06', nova_data: String(novo).slice(0, 10),
      origem: 'prorrogacao', obs: `Prorrogação para ${String(novo).slice(0, 10)}`, criado_por: req.user && req.user.nome });
    // Pendência do cedente: juros da prorrogação (custo extra) + tarifa do título
    const total = r2(jurosPend + tarifa + jpendTit);
    let pendencia = null;
    if (total > 0.005) {
      const fm = v => Number(v).toFixed(2).replace('.', ',').replace(/\B(?=(\d{3})+(?!\d))/g, '.');
      const taxaTxt = String(juros).replace('.', ',');
      const motivo = `Prorrogação do título ${t.numero_doc || t.numero || id} (venc. ${String(t.venc_atual).slice(0,10).split('-').reverse().join('/')} → ${String(novo).slice(0,10).split('-').reverse().join('/')}, ${dias} dias, taxa ${taxaTxt}%): juros R$ ${fm(jurosPend)}` + (tarifa > 0 ? ` + tarifa R$ ${fm(tarifa)}` : '')
        + (jpendTit > 0 ? ` + juros pendentes R$ ${fm(jpendTit)}` : '');
      const pr = (await query(
        `insert into pendencia (empresa_id, cedente_id, sacado_id, bordero_id, titulo_id, sentido, tipo, motivo, valor, criado_por, dt_vencimento, jpend_titulo)
         values ($1,$2,$3,$4,$5,'C','D',$6,$7,$8,current_date,$9) returning id`,
        [t.empresa_id, t.cedente_id, t.sacado_id || null, t.bordero_id, id, motivo, total, req.user.id, jpendTit])).rows[0];
      pendencia = { id: pr.id, valor: total, juros: jurosPend, tarifa, juros_pendentes: jpendTit };
    }
    res.json({ ok: true, taxa: juros, dias, liquido: liqAntigo, juros_valor: jurosPend, tarifa, pendencia });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /simular -> cálculo rápido (app dos sócios); reaproveita server/calc.js.
// Carrega os parâmetros do cedente no servidor; só Diretoria.
router.post('/simular', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const cedId = Number(req.body.cedente_id);
    const base = String(req.body.data_base || '').slice(0, 10);
    const parcelas = Array.isArray(req.body.parcelas) ? req.body.parcelas : [];
    if (!cedId) return res.status(400).json({ error: 'Escolha o cedente' });
    if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return res.status(400).json({ error: 'Data base inválida' });
    if (!parcelas.length) return res.status(400).json({ error: 'Informe ao menos um título' });
    const c = (await query(
      `select nome, nome_fantasia, coalesce(taxa_fator,0) des, coalesce(taxa_comissao,0) adv,
              coalesce(float_padrao,0) flo, coalesce(taxa_despesa,0) desp
         from pessoa where id=$1 and eh_cedente`, [cedId])).rows[0];
    if (!c) return res.status(404).json({ error: 'Cedente não encontrado' });
    // Taxas: usa o cadastro; se vier zero, cai para o último borderô do cedente (como na Cuper
    // as taxas ficavam no borderô). Informa a origem para o sócio conferir.
    const IOF_AD_DEFAULT = 0.38;
    let des = Number(c.des), adv = Number(c.adv), iofAd = IOF_AD_DEFAULT, origem = 'cadastro';
    if (des <= 0 || adv <= 0) {
      const ult = (await query(
        `select coalesce(perc_desagio,0) pd, coalesce(perc_comissao,0) pc, coalesce(perc_iof_adicional,0.38) pia
           from bordero where cedente_id=$1 order by dt_movimentacao desc nulls last limit 1`, [cedId])).rows[0];
      if (ult && (Number(ult.pd) > 0 || Number(ult.pc) > 0)) {
        if (des <= 0) des = Number(ult.pd);
        if (adv <= 0) adv = Number(ult.pc);
        iofAd = Number(ult.pia) || IOF_AD_DEFAULT;
        origem = 'último borderô';
      }
    }
    const IOF_AA = 1.88, IOF_AD = iofAd;
    const tot = { valor: 0, fator: 0, adval: 0, iof: 0, iofAd: 0, desp: 0, liquido: 0 };
    const itens = parcelas.map((p) => {
      const valor = Number(p.valor) || 0;
      const venc = String(p.vencimento || '').slice(0, 10);
      const floatD = (p.float_dias != null && p.float_dias !== '') ? Number(p.float_dias) : Number(c.flo);
      const ef = vencEfetivo(venc, floatD);
      const dias = Math.max(0, diasEntre(base, ef));
      const r = calcTitulo(valor, dias, des, adv, IOF_AA, IOF_AD, Number(c.desp));
      tot.valor += valor; tot.fator += r.fator; tot.adval += r.adval; tot.iof += r.iof;
      tot.iofAd += r.iofAd; tot.desp += r.desp; tot.liquido += r.liquido;
      const y = ef.getFullYear(), m = ('0' + (ef.getMonth() + 1)).slice(-2), d = ('0' + ef.getDate()).slice(-2);
      return { valor, vencimento: venc, float_dias: floatD, venc_efetivo: `${y}-${m}-${d}`, dias,
        fator: r.fator, adval: r.adval, iof: r.iof, iofAd: r.iofAd, desp: r.desp, liquido: r.liquido };
    });
    for (const k in tot) tot[k] = Math.round(tot[k] * 100) / 100;
    res.json({
      cedente: { id: cedId, nome: c.nome, nome_fantasia: c.nome_fantasia,
        taxa_desagio: des, taxa_advalorem: adv, float_padrao: Number(c.flo), taxa_despesa: Number(c.desp), origem_taxa: origem },
      iof: { aa: IOF_AA, adic: IOF_AD }, itens, total: tot });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /pagamentos?empresa=&pago=0|1&q= -> borderôs p/ pagamento ao cedente
router.get('/pagamentos', exigeLogin, async (req, res) => {
  try {
    const where = []; const p = [];
    if (req.query.empresa) { p.push(Number(req.query.empresa)); where.push(`b.empresa_id=$${p.length}`); }
    if (req.query.pago === '1') where.push('b.pago');
    // "a pagar" = não pago E com líquido a pagar > 0 (líquido - recompra - pendências); zero-líquido já baixa sozinho
    else if (req.query.pago === '0') where.push(`(b.pago is not true and (coalesce(b.valor_liquido,0)-coalesce(b.valor_recompra,0)-coalesce(b.valor_pendencias,0)) > 0.005)`);
    if (req.query.q) {
      const c = condBusca(req.query.q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] });
      if (c) where.push(c);
    }
    where.push(`b.situacao <> 'C'`);
    where.push('b.simulacao is not true'); // simulação não é borderô confirmado
    // Pagamento ao cedente é recurso novo: só borderôs a partir de 01/12/2026 (os antigos não têm
    // como ser preenchidos). Decisão do Leo (01/12).
    where.push(`b.dt_movimentacao >= '2026-12-01'`);
    const wsql = where.length ? 'where ' + where.join(' and ') : '';
    const rows = (await query(
      `select b.id, b.numero, b.empresa_id, e.nome_fantasia as empresa, c.nome as cedente, c.cpf_cnpj,
              b.valor_liquido, coalesce(b.valor_recompra,0) as valor_recompra,
              coalesce(b.valor_pendencias,0) as valor_pendencias,
              (coalesce(b.valor_liquido,0)-coalesce(b.valor_recompra,0)-coalesce(b.valor_pendencias,0)) as liquido_pagar,
              b.dt_movimentacao::text as dt_movimentacao, b.pago,
              b.dt_pagamento::text as dt_pagamento, b.valor_pago, b.forma_pagamento
         from bordero b
         join empresa e on e.id=b.empresa_id
         left join pessoa c on c.id=b.cedente_id
         ${wsql}
         order by b.pago asc, b.dt_movimentacao desc nulls last
         limit 300`, p)).rows;
    res.json({ borderos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/pagar {dt_pagamento, valor_pago, forma} -> paga o cedente
router.post('/borderos/:id/pagar', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const b = (await query('select id, valor_liquido from bordero where id=$1', [id])).rows[0];
    if (!b) return res.status(404).json({ error: 'Borderô não encontrado' });
    const dt = req.body.dt_pagamento && /^\d{4}-\d{2}-\d{2}$/.test(req.body.dt_pagamento) ? req.body.dt_pagamento : null;
    const valor = req.body.valor_pago != null && req.body.valor_pago !== '' ? Number(req.body.valor_pago) : Number(b.valor_liquido);
    const forma = req.body.forma ? String(req.body.forma).slice(0, 40) : null;
    await query(
      `update bordero set pago=true, dt_pagamento=coalesce($1::date, current_date), valor_pago=$2, forma_pagamento=$3 where id=$4`,
      [dt, valor, forma, id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /borderos/:id/estornar-pagamento -> desfaz o pagamento ao cedente
router.post('/borderos/:id/estornar-pagamento', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const r = (await query(`update bordero set pago=false, dt_pagamento=null, valor_pago=null, forma_pagamento=null where id=$1 returning id`, [id])).rows[0];
    if (!r) return res.status(404).json({ error: 'Borderô não encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /situacoes-cobranca?todas=1 -> lista para filtros/selects (ativas por padrão)
router.get('/situacoes-cobranca', async (req, res) => {
  try {
    const todas = req.query.todas === '1';
    const rows = (await query(
      `select id, nome, ordem, esconde, ativo from situacao_cobranca ${todas ? '' : 'where ativo'} order by ordem, nome`)).rows;
    res.json({ situacoes: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/:id/situacao-cobranca {situacao_cobranca_id} -> troca a situação de cobrança
router.post('/titulos/:id/situacao-cobranca', exigeLogin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sc = Number(req.body.situacao_cobranca_id);
    if (!sc) return res.status(400).json({ error: 'Informe a situação' });
    const ok = (await query('select id from situacao_cobranca where id=$1 and ativo', [sc])).rows[0];
    if (!ok) return res.status(400).json({ error: 'Situação inválida' });
    const t = (await query('update titulo set situacao_cobranca_id=$1 where id=$2 returning id', [sc, id])).rows[0];
    if (!t) return res.status(404).json({ error: 'Título não encontrado' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /titulos/situacao-cobranca-lote — muda a cobrança de VÁRIOS títulos de uma vez.
// body: { situacao_cobranca_id, ids?:[...] (selecionados) | filtro?:{...mesmos filtros da Consulta},
//         previa:true -> só conta (por empresa e por cedente); confirma_qtd -> grava se a contagem bater }
// Só títulos em aberto (N/P) e que ainda não estão na situação escolhida.
router.post('/titulos/situacao-cobranca-lote', exigeLogin, async (req, res) => {
  const cli = await pool.connect();
  try {
    const sc = Number(req.body.situacao_cobranca_id);
    if (!sc) return res.status(400).json({ error: 'Informe a situação' });
    const scRow = (await cli.query('select id, nome from situacao_cobranca where id=$1 and ativo', [sc])).rows[0];
    if (!scRow) return res.status(400).json({ error: 'Situação inválida' });
    let where, p;
    if (Array.isArray(req.body.ids) && req.body.ids.length) {
      const ids = req.body.ids.map(Number).filter(n => Number.isInteger(n) && n > 0);
      if (!ids.length) return res.status(400).json({ error: 'Nenhum título' });
      p = [ids]; where = ['t.id = any($1::int[])'];
    } else if (req.body.filtro && typeof req.body.filtro === 'object') {
      const qs = {};
      Object.keys(req.body.filtro).forEach(k => { if (req.body.filtro[k] != null) qs[k] = String(req.body.filtro[k]); });
      // trava: nunca a carteira inteira — precisa de cedente/sacado, período, cobrança ou borderô
      if (!['q', 'pid', 'cq', 'cpid', 'sq', 'spid', 'de', 'ate', 'sitcob', 'bordero'].some(k => qs[k] && qs[k].trim()))
        return res.status(400).json({ error: 'Filtre a consulta antes (cedente/sacado, período ou cobrança)' });
      ({ where, p } = filtroConsulta(qs));
    } else return res.status(400).json({ error: 'Informe os títulos' });
    where.push(`t.situacao in ('N','P')`);
    p.push(sc); where.push(`coalesce(t.situacao_cobranca_id,0) <> $${p.length}`);
    const fromSql = `from titulo t
         join bordero b on b.id = t.bordero_id
         join empresa e on e.id = b.empresa_id
         left join pessoa c on c.id = b.cedente_id
         left join pessoa s on s.id = t.sacado_id
         left join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
        where ${where.join(' and ')}`;
    const porEmp = (await cli.query(
      `select b.empresa_id, e.nome_fantasia as empresa, count(*)::int as qtd,
              coalesce(sum(t.valor_titulo),0) as valor, coalesce(sum(coalesce(t.saldo_devedor, t.valor_titulo)),0) as saldo
         ${fromSql} group by b.empresa_id, e.nome_fantasia order by b.empresa_id`, p)).rows;
    const qtd = porEmp.reduce((a, x) => a + x.qtd, 0);
    if (req.body.previa) {
      const porCed = (await cli.query(
        `select c.nome as cedente, b.empresa_id, count(*)::int as qtd, coalesce(sum(t.valor_titulo),0) as valor
           ${fromSql} group by c.nome, b.empresa_id order by c.nome, b.empresa_id limit 40`, p)).rows;
      const porSit = (await cli.query(
        `select coalesce(sc.nome,'(sem)') as situacao, count(*)::int as qtd
           ${fromSql} group by 1 order by 2 desc`, p)).rows;
      return res.json({ previa: true, situacao: scRow.nome, qtd, por_empresa: porEmp, por_cedente: porCed, situacao_atual: porSit });
    }
    if (Number(req.body.confirma_qtd) !== qtd)
      return res.status(409).json({ error: `A quantidade mudou (agora são ${qtd} títulos). Confira de novo.`, qtd });
    await cli.query('begin');
    const r = await cli.query(
      `update titulo t set situacao_cobranca_id = $${p.length} where t.id in (select t.id ${fromSql})`, p);
    await cli.query('commit');
    res.json({ ok: true, alterados: r.rowCount, situacao: scRow.nome, por_empresa: porEmp });
  } catch (err) {
    try { await cli.query('rollback'); } catch (_) {}
    res.status(500).json({ error: String(err.message || err) });
  } finally { cli.release(); }
});

// Cadastro das situações (UTILITÁRIOS) — Diretoria
router.post('/situacoes-cobranca', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const nome = String(req.body.nome || '').trim();
    if (!nome) return res.status(400).json({ error: 'Informe o nome da situação' });
    const ordem = Number(req.body.ordem) || 99;
    const esconde = req.body.esconde === true;
    const r = (await query(
      `insert into situacao_cobranca (nome, ordem, esconde) values ($1,$2,$3)
       on conflict (nome) do nothing returning id`, [nome, ordem, esconde])).rows[0];
    if (!r) return res.status(409).json({ error: 'Já existe uma situação com esse nome' });
    res.json({ ok: true, id: r.id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

router.patch('/situacoes-cobranca/:id', exigeLogin, exigeDiretoria, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const sets = [], vals = [];
    if (req.body.nome !== undefined) { vals.push(String(req.body.nome).trim()); sets.push(`nome=$${vals.length}`); }
    if (req.body.ordem !== undefined) { vals.push(Number(req.body.ordem) || 0); sets.push(`ordem=$${vals.length}`); }
    if (req.body.esconde !== undefined) { vals.push(req.body.esconde === true); sets.push(`esconde=$${vals.length}`); }
    if (req.body.ativo !== undefined) { vals.push(req.body.ativo !== false); sets.push(`ativo=$${vals.length}`); }
    if (!sets.length) return res.status(400).json({ error: 'Nada para alterar' });
    vals.push(id);
    const r = (await query(`update situacao_cobranca set ${sets.join(', ')} where id=$${vals.length} returning id`, vals)).rows[0];
    if (!r) return res.status(404).json({ error: 'Situação não encontrada' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /tipos-documento -> opções do select de tipo
router.get('/tipos-documento', async (req, res) => {
  try {
    const rows = (await query(`select id, descricao from tipo_documento order by id`)).rows;
    res.json({ tipos: rows });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// GET /cedentes/by-doc?doc=  -> acha um cedente pelo CNPJ/CPF (p/ casar o emitente da NF-e)
router.get('/cedentes/by-doc', async (req, res) => {
  try {
    const digits = String(req.query.doc || '').replace(/\D/g, '');
    if (!digits) return res.json({});
    const r = (await query(
      `select id, nome, cpf_cnpj, coalesce(taxa_fator,0) as taxa_desagio, coalesce(taxa_comissao,0) as taxa_advalorem,
              coalesce(taxa_despesa,0) as taxa_despesa, coalesce(taxa_juros,0) as taxa_juros, coalesce(float_padrao,0) as float_padrao,
              coalesce(doc_contrato_social,false) as doc_contrato_social,
              coalesce(doc_contrato_fomento,false) as doc_contrato_fomento,
              coalesce(doc_id_socios,false) as doc_id_socios,
              coalesce(doc_cartao_cnpj,false) as doc_cartao_cnpj,
              (select coalesce(json_agg(json_build_object(
                 'tipo_doc_id', tt.tipo_doc_id, 'taxa_fator', tt.taxa_fator, 'taxa_comissao', tt.taxa_comissao,
                 'taxa_juros', tt.taxa_juros, 'taxa_prorroga', tt.taxa_prorroga, 'taxa_despesa', tt.taxa_despesa,
                 'float_padrao', tt.float_padrao)), '[]'::json)
                 from pessoa_taxa_tipo tt where tt.pessoa_id = pessoa.id) as taxas_tipo
         from pessoa where eh_cedente and regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') = $1 limit 1`, [digits])).rows[0];
    res.json(r || {});
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// Dados de contato lidos da NF-e (destinatário) no formato do cadastro: endereço "LOGRADOURO, Nº, BAIRRO",
// CEP só dígitos, telefone só dígitos, tudo em MAIÚSCULAS (menos e-mail).
function dadosNfParaCadastro(d) {
  if (!d || typeof d !== 'object') return {};
  const up = (v) => String(v || '').replace(/\s+/g, ' ').trim().toLocaleUpperCase('pt-BR');
  const o = {};
  const lg = up(d.logradouro), ba = up(d.bairro);
  const end = [lg, ba && lg.indexOf(ba) < 0 ? ba : ''].filter(Boolean).join(', ');
  if (end) o.endereco = end;
  const cep = String(d.cep || '').replace(/\D/g, ''); if (cep.length === 8) o.cep = cep;
  if (up(d.cidade)) o.cidade = up(d.cidade);
  if (/^[A-Z]{2}$/.test(up(d.uf))) o.uf = up(d.uf);
  const tel = String(d.telefone || '').replace(/\D/g, ''); if (tel.length >= 10 && tel.length <= 11) o.telefone = tel;
  const ie = up(d.ie); if (ie && ie !== 'ISENTO' ? ie.replace(/\D/g, '').length >= 5 : ie === 'ISENTO') o.inscricao_estadual = ie;
  const em = String(d.email || '').trim().toLowerCase(); if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(em)) o.email = em;
  return o;
}
// completa só os campos VAZIOS do cadastro (nunca sobrescreve o que já foi preenchido)
async function completaCadastro(id, dados) {
  const cols = Object.keys(dados); if (!cols.length) return [];
  const sets = cols.map((c, i) => `${c} = case when coalesce(trim(${c}::text),'')='' then $${i + 2} else ${c} end`);
  const antes = (await query(`select ${cols.join(',')} from pessoa where id=$1`, [id])).rows[0] || {};
  await query(`update pessoa set ${sets.join(', ')} where id=$1`, [id, ...cols.map(c => dados[c])]);
  return cols.filter(c => !String(antes[c] == null ? '' : antes[c]).trim());
}

// POST /sacados/ensure {cpf_cnpj, nome, dados} -> acha pelo doc ou cria um sacado mínimo (p/ importar NF-e).
// dados = contato do destinatário lido da nota: completa os campos vazios do cadastro, sem abrir janela.
router.post('/sacados/ensure', exigeLogin, async (req, res) => {
  try {
    const r = await garanteSacado(req.body || {});
    if (r.error) return res.status(400).json(r);
    res.json(r);
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
// Usado também pela Análise de crédito (sacado novo pela consulta Serasa, 21/12).
async function garanteSacado(body) {
    const digits = String(body.cpf_cnpj || '').replace(/\D/g, '');
    const nome = String(body.nome || '').trim();
    const dnf = dadosNfParaCadastro(body.dados);
    if (digits) {
      const ex = (await query(
        `select id, nome from pessoa where regexp_replace(coalesce(cpf_cnpj,''),'\\D','','g') = $1 limit 1`, [digits])).rows[0];
      if (ex) {
        await query(`update pessoa set eh_sacado=true where id=$1 and eh_sacado is not true`, [ex.id]);
        const completou = await completaCadastro(ex.id, dnf);
        return { id: ex.id, nome: ex.nome, novo: false, completou };
      }
    }
    // sem CNPJ (ex.: lido de imagem): reaproveita sacado com o mesmo nome antes de criar outro
    if (!digits && nome) {
      const exN = (await query(`select id, nome from pessoa where eh_sacado and upper(trim(nome))=upper($1) order by inativo, id limit 1`, [nome])).rows[0];
      if (exN) { const completou = await completaCadastro(exN.id, dnf); return { id: exN.id, nome: exN.nome, novo: false, completou }; }
    }
    // sacado novo com CNPJ: completa com os dados públicos da Receita (endereço, CEP, cidade, e-mail, telefone)
    let rf = null;
    if (digits.length === 14) { const x = await consultaCnpj(digits, 10000); if (!x.error) rf = x; }
    const nomeFinal = (rf && rf.nome) || nome || ''; // Receita é a fonte oficial da razão social
    if (!nomeFinal) return { error: 'Sacado sem nome e sem CNPJ para criar' };
    const pf = digits.length === 11;
    const docFmt = digits || null; // banco guarda só os dígitos
    const nid = Number((await query(`select coalesce(max(id),0)+1 as n from pessoa`)).rows[0].n);
    const r = (await query(
      `insert into pessoa (id, nome, nome_fantasia, cpf_cnpj, pessoa_fisica, eh_sacado, eh_cedente, status, dt_cadastro,
                           endereco, cep, cidade, uf, email, telefone)
       values ($1,$2,$3,$4,$5,true,false,'N',current_date,$6,$7,$8,$9,$10,$11) returning id, nome`,
      [nid, String(nomeFinal).toLocaleUpperCase('pt-BR'), rf ? (rf.nome_fantasia || null) : null, docFmt, pf,
        rf ? (rf.endereco || null) : null, rf ? (rf.cep || null) : null, rf ? (rf.cidade || null) : null,
        rf ? (rf.uf || null) : null, rf ? (rf.email || null) : null, rf ? (rf.telefone || null) : null])).rows[0];
    const completou = await completaCadastro(r.id, dnf); // o que a Receita não trouxe vem da nota (ex.: inscrição estadual)
    return { id: r.id, nome: r.nome, novo: true, receita: !!rf, completou };
}

// ===== PENDÊNCIAS DO CLIENTE (cedente) =====
// Exceção de empresa: cruzam as duas empresas (como a Consulta de títulos).
// Só de cedente ATIVO (ao vivo): inativo nem aparece no filtro.
const PEND_ATIVO = `(not c.inativo and (
    not c.eh_cedente
    or exists(select 1 from bordero bb join titulo tt on tt.bordero_id=bb.id where bb.cedente_id=c.id and tt.situacao in ('N','P'))
    or exists(select 1 from bordero bb where bb.cedente_id=c.id and bb.dt_movimentacao >= current_date - interval '1 year')
  ))`;

// GET /pendencias?status=A|R|todas&empresa=1|2&q=&sentido=C|F
router.get('/pendencias', async (req, res) => {
  try {
    const status = req.query.status === 'R' ? 'R' : (req.query.status === 'todas' ? null : 'A');
    const empresa = req.query.empresa ? Number(req.query.empresa) : null;
    const sentido = (req.query.sentido === 'C' || req.query.sentido === 'F') ? req.query.sentido : null;
    const q = String(req.query.q || '').trim();
    // Pendências aparecem SEMPRE, mesmo de cedente inativo: a pendência em aberto
    // é a própria razão para ainda constar. (Não aplicar o filtro de "Ativos" aqui.)
    const where = [];
    const p = [];
    if (status) { p.push(status); where.push(`pe.status = $${p.length}`); }
    if (empresa) { p.push(empresa); where.push(`pe.empresa_id = $${p.length}`); }
    if (sentido) { p.push(sentido); where.push(`pe.sentido = $${p.length}`); }
    if (req.query.cedente_id) { p.push(Number(req.query.cedente_id)); where.push(`pe.cedente_id = $${p.length}`); }
    if (q) {
      where.push(condBusca(q, p, { nomes: ['c.nome'], docs: ['c.cpf_cnpj'] }));
    }
    const rows = (await query(
      `select pe.*, pe.dt_criacao::text as criacao, pe.dt_resolucao::text as resolucao, pe.dt_vencimento::text as vencimento,
              pe.valor as valor_original,
              case when pe.status = 'A' then coalesce(pe.saldo, pe.valor) else pe.valor end as valor,
              coalesce(c.taxa_juros, 0) as cedente_juros,
              (select max(pb.dt_pagamento)::text from pendencia_baixa pb where pb.pendencia_id = pe.id and not pb.estornado) as ult_pagamento,
              (select coalesce(sum(pb.principal),0) from pendencia_baixa pb where pb.pendencia_id = pe.id and not pb.estornado) as total_pago,
              c.nome as cedente, s.nome as sacado, e.nome_fantasia as empresa, b.numero as bordero_numero
         from pendencia pe
         join pessoa c on c.id = pe.cedente_id
         left join pessoa s on s.id = pe.sacado_id
         left join empresa e on e.id = pe.empresa_id
         left join bordero b on b.id = pe.bordero_id
        where ${where.join(' and ')}
        order by pe.status asc, pe.dt_criacao desc
        limit 500`, p)).rows;
    const tot = rows.filter(r => r.status === 'A')
      .reduce((a, r) => { const v = Number(r.valor) || 0; a[r.sentido] = (a[r.sentido] || 0) + v; return a; }, {});
    res.json({ pendencias: rows, totais: { cedente_deve: tot.C || 0, factoring_deve: tot.F || 0 } });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// POST /pendencias  (manual) {empresa_id, cedente_id, sacado_id?, sentido, motivo, valor}
router.post('/pendencias', exigeLogin, async (req, res) => {
  try {
    const empresa_id = Number(req.body.empresa_id);
    const cedente_id = Number(req.body.cedente_id);
    // tipo: 'D' dívida (vira receita) | 'A' adiantamento (não é receita); os dois = cedente deve
    const tipo = (req.body.tipo === 'A' || req.body.tipo === 'D') ? req.body.tipo : null;
    const sentido = tipo ? 'C' : ((req.body.sentido === 'F') ? 'F' : 'C');
    const motivo = String(req.body.motivo || '').trim() || (tipo === 'A' ? 'Adiantamento' : tipo === 'D' ? 'Dívida' : sentido === 'F' ? 'Factoring deve ao cedente' : '');
    const valor = Number(req.body.valor) || 0;
    if (![1, 2].includes(empresa_id)) return res.status(400).json({ error: 'Escolha a empresa (Negocial ou NF)' });
    if (!cedente_id) return res.status(400).json({ error: 'Escolha o cedente' });
    if (!motivo) return res.status(400).json({ error: 'Informe o motivo' });
    if (!(valor > 0)) return res.status(400).json({ error: 'Informe o valor' });
    const r = (await query(
      `insert into pendencia (empresa_id, cedente_id, sacado_id, sentido, tipo, motivo, valor, criado_por, dt_vencimento)
       values ($1,$2,$3,$4,$5,$6,$7,$8, coalesce($9::date, current_date)) returning id`,
      [empresa_id, cedente_id, req.body.sacado_id ? Number(req.body.sacado_id) : null, sentido, tipo, motivo, valor, req.user.id,
       /^\d{4}-\d{2}-\d{2}$/.test(req.body.dt_vencimento || '') ? req.body.dt_vencimento : null])).rows[0];
    res.json({ ok: true, id: r.id });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

// PATCH /pendencias/:id/resolver {obs?}  |  /reabrir
router.patch('/pendencias/:id/resolver', exigeLogin, async (req, res) => {
  try {
    const r = (await query(
      `update pendencia set status='R', dt_resolucao=now(), obs_resolucao=$1 where id=$2 and status='A' returning id`,
      [String(req.body.obs || '').trim() || null, Number(req.params.id)])).rows[0];
    if (!r) return res.status(404).json({ error: 'Pendência não encontrada ou já resolvida' });
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});
// POST /pendencias/:id/pagamento {dt_pagamento, valor (principal), juros, taxa, dias, obs}
//   Recebe (ou paga) a pendência como na recompra: juros de atraso editáveis e valor parcial.
//   Parcial: o saldo continua em aberto. Quitado: a pendência é resolvida.
router.post('/pendencias/:id/pagamento', exigeLogin, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const dt = /^\d{4}-\d{2}-\d{2}$/.test(req.body.dt_pagamento || '') ? req.body.dt_pagamento : null;
    if (!dt) return res.status(400).json({ error: 'Informe a data do pagamento' });
    const valor = Math.round((Number(req.body.valor) || 0) * 100) / 100;
    const juros = Math.max(0, Math.round((Number(req.body.juros) || 0) * 100) / 100);
    if (!(valor > 0) && !(juros > 0)) return res.status(400).json({ error: 'Informe o valor recebido' });
    await client.query('begin');
    const pe = (await client.query(`select id, status, coalesce(saldo, valor) as saldo from pendencia where id=$1 for update`, [id])).rows[0];
    if (!pe || pe.status !== 'A') { await client.query('rollback'); return res.status(404).json({ error: 'Pendência não encontrada ou já resolvida' }); }
    const saldo = Number(pe.saldo) || 0;
    if (valor > saldo + 0.005) { await client.query('rollback'); return res.status(400).json({ error: 'O valor é maior que o saldo da pendência' }); }
    const obs = String(req.body.obs || '').trim() || null;
    await client.query(
      `insert into pendencia_baixa (pendencia_id, dt_pagamento, principal, juros, taxa_juros, dias, obs, criado_por)
       values ($1,$2::date,$3,$4,$5,$6,$7,$8)`,
      [id, dt, valor, juros, req.body.taxa != null && req.body.taxa !== '' ? Number(req.body.taxa) : null,
       Math.max(0, Math.round(Number(req.body.dias) || 0)), obs, req.user && req.user.id]);
    const novo = Math.round((saldo - valor) * 100) / 100;
    const quitada = novo <= 0.005;
    await client.query(
      `update pendencia set saldo=$2, status=$3::text, dt_resolucao=case when $3::text='R' then now() else null end,
         obs_resolucao=case when $3::text='R' then coalesce($4::text, obs_resolucao) else obs_resolucao end where id=$1`,
      [id, quitada ? 0 : novo, quitada ? 'R' : 'A', obs]);
    await client.query('commit');
    res.json({ ok: true, quitada, saldo: quitada ? 0 : novo });
  } catch (err) { try { await client.query('rollback'); } catch (_) {} res.status(500).json({ error: String(err.message || err) }); }
  finally { client.release(); }
});
// DELETE /pendencias/:id -> exclui pendência em aberto, sem pagamento e não abatida em borderô
router.delete('/pendencias/:id', exigeLogin, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('begin');
    const pe = (await client.query(`select id, status, bordero_abatimento_id from pendencia where id=$1 for update`, [id])).rows[0];
    if (!pe) { await client.query('rollback'); return res.status(404).json({ error: 'Pendência não encontrada' }); }
    if (pe.status !== 'A') { await client.query('rollback'); return res.status(400).json({ error: 'Só dá para excluir pendência em aberto. Reabra antes, se precisar.' }); }
    if (pe.bordero_abatimento_id) { await client.query('rollback'); return res.status(400).json({ error: 'Pendência já abatida em borderô: exclua/altere o borderô antes' }); }
    const pg = (await client.query(`select count(*)::int n from pendencia_baixa where pendencia_id=$1 and not estornado`, [id])).rows[0];
    if (pg.n > 0) { await client.query('rollback'); return res.status(400).json({ error: 'Pendência com pagamento registrado: estorne/reabra antes de excluir' }); }
    await client.query(`delete from pendencia_baixa where pendencia_id=$1`, [id]);
    await client.query(`delete from pendencia where id=$1`, [id]);
    await client.query('commit');
    res.json({ ok: true });
  } catch (err) { try { await client.query('rollback'); } catch (_) {} res.status(500).json({ error: String(err.message || err) }); }
  finally { client.release(); }
});
router.patch('/pendencias/:id/reabrir', exigeLogin, async (req, res) => {
  try {
    const r = (await query(
      `update pendencia set status='A', dt_resolucao=null, obs_resolucao=null where id=$1 and status='R' returning id`,
      [Number(req.params.id)])).rows[0];
    if (!r) return res.status(404).json({ error: 'Pendência não encontrada ou já aberta' });
    // reabrir desfaz os recebimentos feitos pelo Resolver (o valor volta a ficar todo em aberto)
    await query(`update pendencia_baixa set estornado=true where pendencia_id=$1 and not estornado`, [Number(req.params.id)]);
    await query(`update pendencia set saldo=null where id=$1 and bordero_abatimento_id is null`, [Number(req.params.id)]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: String(err.message || err) }); }
});

module.exports = router;
module.exports.recalcBordero = recalcBordero;
module.exports.recalcTituloBaixas = recalcTituloBaixas;
module.exports.garanteSacado = garanteSacado;
