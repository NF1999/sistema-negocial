'use strict';
// Leitura de arquivo de RETORNO CNAB 400 Bradesco (banco -> empresa).
// Layout conferido com o Manual Bradesco nº 4008.524.0121 v17 (págs. 36-41).

// Tabela de ocorrências de retorno (Bradesco). As não liquidação/baixa são apenas informadas.
const OCORRENCIAS = {
  '02': 'Entrada confirmada', '03': 'Entrada rejeitada',
  '06': 'Liquidação', '09': 'Baixa', '10': 'Baixa (solicitada)',
  '11': 'Em ser (em carteira)', '12': 'Abatimento concedido', '13': 'Abatimento cancelado',
  '14': 'Vencimento alterado', '15': 'Liquidação em cartório', '17': 'Liquidação após baixa',
  '19': 'Confirmação de protesto', '20': 'Confirmação de sustação de protesto',
  '23': 'Encaminhado a protesto', '25': 'Protesto falimentar', '28': 'Débito de tarifas',
  '30': 'Alteração de dados'
};
const LIQUIDACAO = ['06', '15', '17'];          // título pago
const BAIXA = ['09', '10'];                      // baixado no banco
const REJEICAO = ['03'];                         // registro recusado

function n(str, a, b) { return str.slice(a - 1, b); }                 // 1-based inclusivo
function val(str, a, b) { return Number(n(str, a, b).replace(/\D/g, '') || 0) / 100; }
function dataBR(str, a, b) {
  const s = n(str, a, b).replace(/\D/g, '');
  if (s.length !== 6 || s === '000000') return null;
  const dd = s.slice(0, 2), mm = s.slice(2, 4), aa = s.slice(4, 6);
  const ano = Number(aa) >= 70 ? '19' + aa : '20' + aa;
  return ano + '-' + mm + '-' + dd;
}

function parseRetorno(conteudo) {
  const linhas = String(conteudo).replace(/\r/g, '').split('\n').filter(l => l.length >= 400);
  if (!linhas.length) throw new Error('Arquivo de retorno vazio ou com linhas menores que 400 posições.');
  const h = linhas[0];
  if (h[0] !== '0' || h[1] !== '2') throw new Error('Não parece um arquivo de RETORNO CNAB 400 (header inválido).');
  const header = {
    empresa: n(h, 47, 76).trim(), banco: n(h, 77, 79), data_gravacao: dataBR(h, 95, 100),
    data_credito: dataBR(h, 380, 385)
  };
  const registros = [];
  for (const l of linhas) {
    if (l[0] !== '1') continue;                  // só registros de transação
    const oc = n(l, 109, 110);
    registros.push({
      nosso_numero: n(l, 71, 81).replace(/^0+/, '') || '0', nosso_numero_dv: n(l, 82, 82),
      carteira: n(l, 108, 108), ocorrencia: oc, ocorrencia_nome: OCORRENCIAS[oc] || ('Ocorrência ' + oc),
      numero_doc: n(l, 117, 126).trim(), dt_ocorrencia: dataBR(l, 111, 116), dt_vencimento: dataBR(l, 147, 152),
      valor_titulo: val(l, 153, 165), tarifa: val(l, 176, 188), iof: val(l, 215, 227),
      abatimento: val(l, 228, 240), desconto: val(l, 241, 253), valor_pago: val(l, 254, 266),
      juros_mora: val(l, 267, 279), dt_credito: dataBR(l, 296, 301),
      is_liquidacao: LIQUIDACAO.includes(oc), is_baixa: BAIXA.includes(oc), is_rejeicao: REJEICAO.includes(oc)
    });
  }
  const t = linhas[linhas.length - 1];
  const trailer = (t[0] === '9')
    ? { qtd_titulos: Number(n(t, 18, 25).replace(/\D/g, '') || 0), valor_total: val(t, 26, 39) }
    : null;
  return { header, registros, trailer };
}

module.exports = { parseRetorno, OCORRENCIAS, LIQUIDACAO, BAIXA, REJEICAO };
