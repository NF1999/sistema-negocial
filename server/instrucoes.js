'use strict';
// Instruções bancárias CNAB (Bradesco). Catálogo de ocorrências de remessa e helper
// para criar instruções pendentes a partir de ações do sistema (prorrogação, baixa, etc).

// Ocorrências de REMESSA (posições 109-110 do detalhe). 01 = entrada de título (não é instrução).
const OCORRENCIAS = {
  '02': 'Pedido de baixa',
  '04': 'Concessão de abatimento',
  '05': 'Cancelamento de abatimento',
  '06': 'Alteração de vencimento',
  '08': 'Alteração de seu número (nº do documento)',
  '09': 'Pedido de protesto',
  '18': 'Sustar protesto e manter em carteira',
  '31': 'Alteração de outros dados',
};

// Cria (ou atualiza) uma instrução pendente para um título.
// q: função de query (query global ou (sql,params)=>client.query(...)). Retorna o result com .rows.
// Só cria se o título tiver boleto registrado no banco (nosso_numero + já enviado em remessa),
// a menos que exigeRegistrado=false (lançamento manual pode forçar).
async function criarInstrucao(q, opts) {
  const { titulo_id, ocorrencia } = opts;
  const nova_data = opts.nova_data || null;
  const valor = (opts.valor != null && opts.valor !== '') ? Number(opts.valor) : null;
  const origem = opts.origem || 'manual';
  const obs = opts.obs || null;
  const criado_por = opts.criado_por || null;
  const exigeRegistrado = opts.exigeRegistrado !== false;
  if (!titulo_id || !/^\d{2}$/.test(String(ocorrencia || ''))) return null;
  const t = (await q(`select id, nosso_numero, cobranca_remessa from titulo where id=$1`, [titulo_id])).rows[0];
  if (!t) return null;
  if (exigeRegistrado && !(t.nosso_numero && t.cobranca_remessa)) return null; // sem boleto registrado: nada a instruir
  const desc = OCORRENCIAS[ocorrencia] || ('Ocorrência ' + ocorrencia);
  // se já há pendente da mesma ocorrência, atualiza (ex.: prorrogar 2x antes de enviar a remessa)
  const ex = (await q(`select id from instrucao_bancaria where titulo_id=$1 and ocorrencia=$2 and status='P' limit 1`, [titulo_id, ocorrencia])).rows[0];
  if (ex) {
    await q(`update instrucao_bancaria set nova_data=$1, valor=$2, origem=$3, obs=coalesce($4,obs), dt_criacao=now() where id=$5`,
      [nova_data, valor, origem, obs, ex.id]);
    return ex.id;
  }
  const r = (await q(`insert into instrucao_bancaria (titulo_id, ocorrencia, descricao, nova_data, valor, origem, obs, criado_por)
                      values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
    [titulo_id, ocorrencia, desc, nova_data, valor, origem, obs, criado_por])).rows[0];
  return r.id;
}

module.exports = { OCORRENCIAS, criarInstrucao };
