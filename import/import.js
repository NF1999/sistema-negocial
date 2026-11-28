'use strict';
/*
 * Importa os CSVs exportados da Cuper para o banco do sistema novo.
 *
 * Formatos (confirmados nas amostras):
 *   - separador ';', sem aspas, UTF-8
 *   - decimal com ponto (12836.14); sem separador de milhar
 *   - datas TIMESTAMP ISO "AAAA-MM-DD HH:MM:SS.ffff"
 *   - nulo = campo vazio entre ';'
 *   - flags S/N
 *
 * Regras de migração:
 *   - só empresas 1 (Negocial) e 2 (NF) — o export já veio filtrado
 *   - sacado coringa CSA_CODIGO_ID=20916 (A A A CLIENTE): em cada título cujo
 *     sacado é o coringa, troca pelo cedente do borderô e marca era_coringa=true;
 *     o coringa NÃO é migrado como pessoa.
 *   - FKs pendentes (id referenciado que não existe no conjunto) viram NULL.
 *
 * Uso:
 *   node import/import.js           importa de verdade (precisa de DATABASE_URL)
 *   node import/import.js --dry     só lê/transforma e mostra amostras (sem banco)
 */
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { parse } = require('csv-parse');

const CSV_DIR = process.env.CSV_DIR || './dados/csv';
const DRY = process.argv.includes('--dry');
const BATCH = 500;
const CORINGA_ID = 20916;

// ---------- helpers de conversão ----------
const s = (v) => { v = (v == null ? '' : String(v)).trim(); return v === '' ? null : v; };
const i = (v) => { const x = s(v); return x === null ? null : parseInt(x, 10); };
const n = (v) => { const x = s(v); return x === null ? null : Number(x); };
const d = (v) => { const x = s(v); return x === null ? null : x.slice(0, 10); };  // só a data
const b = (v) => { const x = s(v); return x === null ? null : x.toUpperCase() === 'S'; };

// ---------- leitura de CSV (streaming) ----------
function csvStream(file) {
  const full = path.join(CSV_DIR, file);
  return fs.createReadStream(full).pipe(parse({
    columns: (h) => h.map((c) => c.trim().toLowerCase()),
    delimiter: ';',
    quote: false,
    relax_column_count: true,
    skip_empty_lines: true,
    trim: false,
  }));
}
function exists(file) { return fs.existsSync(path.join(CSV_DIR, file)); }

// ---------- inserção ----------
let pool = null;
async function flush(table, cols, rows) {
  if (!rows.length) return;
  if (DRY) return;
  const params = [];
  const tuples = rows.map((r) => {
    const ph = r.map((val) => { params.push(val); return '$' + params.length; });
    return '(' + ph.join(',') + ')';
  });
  const sql = `insert into ${table} (${cols.join(',')}) values ${tuples.join(',')} on conflict do nothing`;
  await pool.query(sql, params);
}

async function load(file, table, cols, mapRow, sample) {
  if (!exists(file)) { console.log(`  (pulado: ${file} não encontrado)`); return 0; }
  let batch = [], total = 0, shown = 0;
  for await (const rec of csvStream(file)) {
    const row = mapRow(rec);
    if (row === null) continue;
    if (DRY && sample && shown < 2) { console.log('   ex:', JSON.stringify(row)); shown++; }
    batch.push(row);
    if (batch.length >= BATCH) { await flush(table, cols, batch); total += batch.length; batch = []; }
  }
  if (batch.length) { await flush(table, cols, batch); total += batch.length; }
  console.log(`  ${table}: ${total} registros`);
  return total;
}

// conjuntos para validar FKs
const pessoaIds = new Set();
const contaIds = new Set();
const tipoDocIds = new Set();
const bancoIds = new Set();
const atividadeIds = new Set();
const classeIds = new Set();
const restricaoIds = new Set();
const borderoIds = new Set();
const borderoCedente = new Map();   // seqId -> cedente_id (validado, para o insert)
const vp = (id) => (id != null && pessoaIds.has(id)) ? id : null;  // pessoa válida ou null
const vin = (set, v) => { const x = i(v); return (x != null && set.has(x)) ? x : null; };  // int válido no set ou null

// Papéis derivados do USO (CSA_TIPO não é confiável: cedentes reais vêm como 'A').
const cedentesUsados = new Set();     // ids que aparecem como BOM_CEDENTE_ID
const sacadosUsados = new Set();      // ids que aparecem como sacado efetivo de título
const borderoCedenteRaw = new Map();  // seqId -> BOM_CEDENTE_ID cru (p/ derivar papéis)

// Pré-passagem: lê borderôs e títulos só para descobrir quem é cedente e quem é sacado.
async function collectUsage() {
  if (exists('BORDERO_MESTRE.csv')) {
    for await (const r of csvStream('BORDERO_MESTRE.csv')) {
      const emp = i(r.bom_empresa_id); if (emp !== 1 && emp !== 2) continue;
      const seq = i(r.bom_sequencia_id); if (seq == null) continue;
      const ced = i(r.bom_cedente_id);
      borderoCedenteRaw.set(seq, ced);
      if (ced != null) cedentesUsados.add(ced);
    }
  }
  if (exists('BORDERO_DETALHE.csv')) {
    for await (const r of csvStream('BORDERO_DETALHE.csv')) {
      const bord = i(r.bod_bordero_mestre_id);
      if (!borderoCedenteRaw.has(bord)) continue;
      let sac = i(r.bod_sacado_id);
      if (sac === CORINGA_ID) sac = borderoCedenteRaw.get(bord);   // coringa vira o cedente
      if (sac != null && sac !== CORINGA_ID) sacadosUsados.add(sac);
    }
  }
  console.log(`  uso: ${cedentesUsados.size} cedentes, ${sacadosUsados.size} sacados`);
}

async function main() {
  if (!DRY) {
    const { Pool } = require('pg');
    const useSsl = /render\.com|sslmode=require/.test(process.env.DATABASE_URL || '');
    pool = new Pool({ connectionString: process.env.DATABASE_URL, ssl: useSsl ? { rejectUnauthorized: false } : false, max: 5 });
  }
  console.log(DRY ? '== DRY RUN (sem banco) ==' : '== Importando para o banco ==');

  // 1) Empresas (fixas: só Negocial e NF)
  if (!DRY) {
    await pool.query(
      `insert into empresa (id, razao_social, nome_fantasia, cnpj, oficial) values
         (1, 'NEGOCIAL FACTORING LTDA', 'Negocial', '03.391.803/0001-02', true),
         (2, 'NEGOCIAL FACTORING LTDA', 'NF', '03.391.803/0001-02', false)
       on conflict (id) do nothing`
    );
  }
  console.log('  empresa: 2 registros (Negocial, NF)');

  // 2) Lookups
  await load('BANCO.csv', 'banco', ['id', 'nome', 'cnab', 'conta_contabil'],
    (r) => { const id = s(r.ban_codigo_id); if (id != null) bancoIds.add(id); return [id, s(r.ban_nome), s(r.ban_cnab), s(r.ban_conta_contabil)]; });

  await load('AGENCIA.csv', 'agencia', ['id', 'banco_id', 'numero', 'nome', 'digito'],
    (r) => { const bid = s(r.agc_banco_id); return [s(r.agc_codigo_id), (bancoIds.has(bid) ? bid : null), s(r.agc_numero), s(r.agc_nome), s(r.agc_digito_verificador)]; });

  await load('PORTADORES.csv', 'portador', ['id', 'descricao', 'tipo'],
    (r) => [s(r.prt_codigo_id), s(r.prt_descricao), s(r.prt_tipo)]);

  await load('TIPO_DOCUMENTO.csv', 'tipo_documento', ['id', 'descricao', 'taxa', 'emitir_boleto', 'qtd_dias'],
    (r) => { const id = i(r.tdc_codigo_id); if (id != null) tipoDocIds.add(id); return [id, s(r.tdc_descricao), n(r.tdc_taxa), b(r.tdc_emitir_boleto), i(r.tdc_qtd_dias)]; });

  await load('TIPO_DOCUMENTO_STATUS.csv', 'motivo_devolucao', ['id', 'descricao', 'perc_juros', 'perc_multa', 'taxa_banco'],
    (r) => [i(r.tds_codigo_id), s(r.tds_descricao), n(r.tds_percem_juros), n(r.tds_percem_multa), n(r.tds_valor_taxa_banco)]);

  await load('CLASSE.csv', 'classe', ['id', 'descricao'],
    (r) => { const id = i(r.cls_codigo_id); if (id != null) classeIds.add(id); return [id, s(r.cls_descricao)]; });

  await load('ATIV_PROFISSIONAL.csv', 'atividade_profissional', ['id', 'descricao'],
    (r) => { const id = i(r.atp_codigo_id); if (id != null) atividadeIds.add(id); return [id, s(r.atp_descricao)]; });

  await load('RISCOS_SCORE.csv', 'risco_score', ['id', 'descricao', 'fator'],
    (r) => [i(r.rsc_codigo_id), s(r.rsc_descricao), n(r.rsc_fator)]);

  await load('RESTRICOES.csv', 'restricao', ['id', 'descricao'],
    (r) => { const id = i(r.rst_codigo_id); if (id != null) restricaoIds.add(id); return [id, s(r.rst_descricao)]; });

  // 2.5) Descobre os papéis (cedente/sacado) pelo uso real
  await collectUsage();

  // 3) Pessoas (cadastro único) — pula o coringa
  await load('CEDENTE_SACADO.csv', 'pessoa',
    ['id', 'tipo_cuper', 'eh_cedente', 'eh_sacado', 'nome', 'nome_fantasia', 'cpf_cnpj', 'pessoa_fisica',
     'email', 'telefone', 'celular', 'status', 'atividade_id', 'classe_id', 'restricao_id', 'risco_score',
     'limite', 'limite_utilizado', 'limite_sacado', 'taxa_fator', 'taxa_comissao', 'taxa_juros', 'taxa_desagio',
     'taxa_prorroga', 'prazo_maximo', 'prazo_minimo', 'dt_contrato', 'dt_cadastro', 'obs'],
    (r) => {
      const id = i(r.csa_codigo_id);
      if (id == null || id === CORINGA_ID) return null;   // não migra o coringa
      pessoaIds.add(id);
      const tipo = s(r.csa_tipo);
      const ehCed = cedentesUsados.has(id);
      const ehSac = sacadosUsados.has(id) || ehCed;       // cadastro único: cedente também é sacado
      return [id, tipo, ehCed, ehSac, s(r.csa_nome), s(r.csa_nome_fantasia), s(r.csa_cpf_cnpj),
        (s(r.csa_pessoa) ? s(r.csa_pessoa).toUpperCase() === 'F' : null),
        s(r.csa_email), s(r.csa_telefone), s(r.csa_celular), s(r.csa_status),
        vin(atividadeIds, r.csa_ativ_prof_id), vin(classeIds, r.csa_classe_id), vin(restricaoIds, r.csa_restrincao_id), n(r.csa_risco_score),
        n(r.csa_limite), n(r.csa_limite_utilizado), n(r.csa_limite_sacado), n(r.csa_val_fator),
        n(r.csa_val_comissao), n(r.csa_val_tx_juros), n(r.csa_val_tx_desagio), n(r.csa_taxa_prorroga),
        i(r.csa_prazo_maximo), i(r.csa_prazo_minimo), d(r.csa_dt_contrato), d(r.csa_dt_cadastro), s(r.csa_obs)];
    }, true);

  // 4) Contas, fiadores, limites, restrições
  await load('CONTA_CEDENTE_SACADO.csv', 'conta_bancaria',
    ['id', 'pessoa_id', 'agencia_id', 'conta', 'compensacao', 'favorecido', 'cpfcnpj_favorecido', 'tipo_favorecido'],
    (r) => { const id = i(r.cos_codigo_id); if (id == null) return null; contaIds.add(id);
      return [id, vp(i(r.cos_cedente_sacado_id)), s(r.cos_agencia_id), s(r.cos_conta), s(r.cos_compensacao),
        s(r.cos_nome_favorecido), s(r.cos_cpfcnpj_favorecido), s(r.cos_tipo_favorecido)]; });

  await load('CEDENTE_FIADOR.csv', 'fiador',
    ['cedente_id', 'fiador_id', 'tipo_fiador', 'tipo_responsavel', 'qtd_cota', 'valor_cota'],
    (r) => { const c = vp(i(r.cfi_cedente_id)), f = vp(i(r.cfi_fiador_id)); if (c == null || f == null) return null;
      return [c, f, s(r.cfi_tipo_fiador), s(r.cfi_tipo_responsavel), n(r.cfi_quantidade_total_cota), n(r.cfi_valor_cota)]; });

  await load('LIMITE_CEDENTE_SACADO.csv', 'limite',
    ['pessoa_id', 'tipo_documento_id', 'tipo', 'valor'],
    (r) => { const p = vp(i(r.lcs_cedente_sacado_id)); if (p == null) return null;
      const td = i(r.lcs_tipo_documento_id);
      return [p, (tipoDocIds.has(td) ? td : null), s(r.lcs_tipo), n(r.lcs_valor)]; });

  await load('LOG_RESTRICOES.csv', 'log_restricao',
    ['id', 'restricao_id', 'pessoa_id', 'tipo', 'obs', 'dt_cadastro'],
    (r) => { const id = i(r.lgr_codigo_id); if (id == null) return null;
      return [id, vin(restricaoIds, r.lgr_restricoes_id), vp(i(r.lgr_cedente_sacado_id)), s(r.lgr_tipo), s(r.lgr_obs), d(r.lgr_dt_cadastro)]; });

  // 5) Borderôs (PK = BOM_SEQUENCIA_ID)
  await load('BORDERO_MESTRE.csv', 'bordero',
    ['id', 'numero', 'empresa_id', 'cedente_id', 'conta_cedente_id', 'nota_fiscal', 'tipo', 'situacao', 'origem',
     'valor_titulos', 'valor_liquido', 'valor_comissao', 'valor_f_compra', 'valor_iof', 'valor_iss', 'valor_pis',
     'valor_cofins', 'valor_csll', 'valor_irenda', 'valor_despesa', 'perc_iof', 'perc_desagio', 'perc_comissao',
     'dt_digitacao', 'dt_movimentacao', 'dt_faturamento', 'pago', 'observacao'],
    (r) => {
      const id = i(r.bom_sequencia_id); if (id == null) return null;
      const emp = i(r.bom_empresa_id); if (emp !== 1 && emp !== 2) return null;   // só Negocial/NF
      const cedente = vp(i(r.bom_cedente_id));
      borderoIds.add(id); borderoCedente.set(id, cedente);
      const conta = i(r.bom_conta_cedente_id);
      return [id, i(r.bom_codigo_id), emp, cedente, (contaIds.has(conta) ? conta : null), s(r.bom_nota_fiscal),
        s(r.bom_tipo), s(r.bom_situacao), s(r.bom_origem), n(r.bom_valor_tot_titulos), n(r.bom_valor_tot_liquido),
        n(r.bom_valor_tot_comissao), n(r.bom_valor_tot_f_compra), n(r.bom_valor_tot_iof), n(r.bom_valor_tot_iss),
        n(r.bom_valor_tot_pis), n(r.bom_valor_tot_cofins), n(r.bom_valor_tot_csll), n(r.bom_valor_tot_irenda),
        n(r.bom_valor_tot_despesa), n(r.bom_percem_iof), n(r.bom_percem_desagio), n(r.bom_percem_comissao),
        d(r.bom_dt_digitacao), d(r.bom_dt_movimentacao), d(r.bom_dt_faturamento), b(r.bom_pago), s(r.bom_observacao)];
    });

  // 6) Títulos (aplica a troca do coringa)
  let coringaTrocas = 0;
  await load('BORDERO_DETALHE.csv', 'titulo',
    ['id', 'bordero_id', 'sacado_id', 'tipo_doc_id', 'portador_id', 'numero_doc', 'valor_titulo', 'valor_liquido',
     'valor_final', 'valor_baixa', 'valor_f_compra', 'valor_comissao', 'valor_desagio', 'valor_juros', 'valor_multa',
     'valor_iof', 'valor_despesa', 'saldo_devedor', 'juros_boleto', 'multa_boleto', 'perc_juros', 'perc_desagio',
     'qtd_dias', 'situacao', 'tipo_juros', 'dt_vencimento', 'dt_baixa', 'dt_digitacao', 'dt_prorrogacao',
     'nosso_numero', 'remessa', 'banco_id', 'agencia_id', 'endossante_id', 'ch_comp', 'ch_conta',
     'cobranca_remessa', 'cobranca_retorno', 'era_coringa'],
    (r) => {
      const id = i(r.bod_codigo_id); if (id == null) return null;
      const bord = i(r.bod_bordero_mestre_id); if (!borderoIds.has(bord)) return null;  // borderô fora do escopo
      let sacado = i(r.bod_sacado_id), era = false;
      if (sacado === CORINGA_ID) { sacado = borderoCedente.get(bord) ?? null; era = true; coringaTrocas++; }
      else { sacado = vp(sacado); }
      const td = i(r.bod_tipo_doc_id);
      const rem = s(r.bod_remessa);                 // histórico 'F'/vazio; o tique de cobrança é recurso novo
      return [id, bord, sacado, (tipoDocIds.has(td) ? td : null), s(r.bod_portador_id), s(r.bod_numero_doc),
        n(r.bod_valor_titulo), n(r.bod_valor_liquido), n(r.bod_valor_final), n(r.bod_valor_baixa), n(r.bod_valor_f_compra),
        n(r.bod_valor_comissao), n(r.bod_valor_desagio), n(r.bod_valor_juros), n(r.bod_valor_multa), n(r.bod_valor_iof),
        n(r.bod_valor_despesa), n(r.bod_saldo_devedor), n(r.bod_juros_boleto), n(r.bod_multa_boleto), n(r.bod_percem_juros),
        n(r.bod_percem_desagio), i(r.bod_qtd_dias), s(r.bod_situacao), s(r.bod_tipo_juros), d(r.bod_dt_vencimento),
        d(r.bod_dt_baixa), d(r.bod_dt_digitacao), d(r.bod_dt_prorrogacao), s(r.bod_nosso_numero), rem,
        s(r.bod_banco_id), s(r.bod_agencia_id), vp(i(r.bod_endossante_id)), s(r.bod_ch_comp), s(r.bod_ch_conta),
        false, false, era];
    });
  console.log(`  (trocas de sacado coringa->cedente: ${coringaTrocas})`);

  if (!DRY) await pool.end();
  console.log('Concluído.');
}

main().catch((e) => { console.error('ERRO:', e); process.exit(1); });
