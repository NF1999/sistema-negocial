'use strict';
// Geração de arquivo de REMESSA CNAB 400 Bradesco (cobrança registrada, carteira 09).
// Layout conferido com o Manual Bradesco nº 4008.524.0121 v17 (pp. 8-10, 16-19).
// Cada registro tem 400 posições; o DV do nosso número reaproveita boleto_bradesco.js.

const { dvNossoNumero } = require('./boleto_bradesco');

function num(v, n) { v = String(v == null ? '' : v).replace(/\D/g, ''); return v.length >= n ? v.slice(-n) : '0'.repeat(n - v.length) + v; }
function alpha(v, n) {
  v = String(v == null ? '' : v)
    .normalize('NFD').replace(/[̀-ͯ]/g, '') // tira acentos
    .toUpperCase().replace(/[^0-9A-Z \-.,/]/g, ' ');
  return (v.length >= n ? v.slice(0, n) : v + ' '.repeat(n - v.length));
}
function ddmmaa(d) {
  const x = d instanceof Date ? d : new Date(String(d).slice(0, 10) + 'T00:00:00');
  const p = n => String(n).padStart(2, '0');
  return p(x.getDate()) + p(x.getMonth() + 1) + String(x.getFullYear()).slice(-2);
}
function cent(v) { return num(Math.round(Number(v || 0) * 100), 13); }

// Header (registro tipo 0)
function header(cfg, dataGeracao, seqRemessa) {
  const codEmpresa = num(cfg.codigo_empresa || cfg.convenio || cfg.cedente || 0, 20);
  let r = '';
  r += '0';                                   // 001 identificação do registro
  r += '1';                                   // 002 remessa
  r += 'REMESSA';                             // 003-009
  r += '01';                                  // 010-011 código de serviço
  r += alpha('COBRANCA', 15);                 // 012-026 literal serviço
  r += codEmpresa;                            // 027-046 código da empresa (Bradesco)
  r += alpha(cfg.nome_empresa || 'NEGOCIAL FACTORING LTDA', 30); // 047-076 nome da empresa
  r += '237';                                 // 077-079 código Bradesco na compensação
  r += alpha('BRADESCO', 15);                 // 080-094 nome do banco
  r += ddmmaa(dataGeracao);                   // 095-100 data da gravação
  r += ' '.repeat(8);                         // 101-108 brancos
  r += 'MX';                                  // 109-110 identificação do sistema
  r += num(seqRemessa, 7);                    // 111-117 nº sequencial de remessa
  r += ' '.repeat(277);                       // 118-394 brancos
  r += num(1, 6);                             // 395-400 sequencial do registro
  return r;
}

// Detalhe (registro de transação tipo 1)
function detalhe(cfg, t, seq) {
  const nn = num(t.nosso_numero, 11);
  const dv = dvNossoNumero(cfg.carteira, nn);
  const doc = String(t.sacado_doc || '').replace(/\D/g, '');
  const pf = doc.length <= 11;               // CPF (01) ou CNPJ (02)
  const cedDoc = String(t.cedente_doc || '').replace(/\D/g, ''); // sacador/avalista = cedente
  // mora por dia (R$) a partir do juros mensal configurado
  const moraDia = cfg.juros_mes ? (Number(t.valor_boleto) * Number(cfg.juros_mes) / 100 / 30) : 0;
  const multa = Number(cfg.multa_pct || 0) > 0;

  let r = '';
  r += '1';                                   // 001 identificação do registro
  r += num(0, 19);                            // 002-020 débito automático (não usado) -> zeros
  r += '0';                                   // 021 zero
  r += num(cfg.carteira, 3);                  // 022-024 carteira
  r += num(cfg.agencia, 5);                   // 025-029 agência (sem dígito)
  r += num(cfg.conta, 7);                     // 030-036 conta-corrente
  r += num(cfg.conta_dv, 1);                  // 037 dígito da conta
  r += alpha('T' + num(t.id, 10), 25);        // 038-062 nº controle do participante (id do título)
  r += '000';                                 // 063-065 código do banco p/ débito
  r += multa ? '2' : '0';                     // 066 campo de multa
  r += multa ? num(Math.round(Number(cfg.multa_pct) * 100), 4) : '0000'; // 067-070 % multa
  r += nn;                                    // 071-081 nosso número
  r += String(dv);                            // 082 DV do nosso número
  r += num(0, 10);                            // 083-092 desconto bonificação/dia
  r += '2';                                   // 093 condição emissão (2 = cliente emite, banco processa)
  r += 'N';                                   // 094 não emite boleto p/ débito automático
  r += ' '.repeat(10);                        // 095-104 identificação da operação
  r += ' ';                                   // 105 indicador de rateio
  r += '0';                                   // 106 endereçamento aviso débito
  r += '00';                                  // 107-108 qtd pagamentos
  const ocor = /^\d{2}$/.test(t.ocorrencia || '') ? t.ocorrencia : '01';
  r += ocor;                                  // 109-110 ocorrência (01 entrada; 02 baixa; 04 abat.; 06 alt.venc.; 09 protesto; 18 sustar)
  r += alpha(t.numero_doc || t.id, 10);       // 111-120 nº do documento
  r += ddmmaa((ocor === '06' && t.nova_data) ? t.nova_data : t.dt_vencimento); // 121-126 vencimento (nova data na alteração 06)
  r += cent(t.valor_boleto);                  // 127-139 valor do título
  r += '000';                                 // 140-142 banco encarregado
  r += '00000';                               // 143-147 agência depositária
  r += '01';                                  // 148-149 espécie (01 = duplicata)
  r += 'N';                                   // 150 aceite
  r += ddmmaa(t.dt_emissao || new Date());    // 151-156 data de emissão
  r += '00';                                  // 157-158 1ª instrução
  r += '00';                                  // 159-160 2ª instrução
  r += cent(moraDia);                         // 161-173 valor mora/dia
  r += '000000';                              // 174-179 data limite desconto
  r += num(0, 13);                            // 180-192 valor do desconto
  r += num(0, 13);                            // 193-205 valor do IOF
  r += (ocor === '04' && t.valor_abatimento) ? cent(t.valor_abatimento) : num(0, 13); // 206-218 valor do abatimento (concessão 04)
  r += pf ? '01' : '02';                      // 219-220 tipo de inscrição do pagador
  r += num(doc, 14);                          // 221-234 CPF/CNPJ do pagador
  r += alpha(t.sacado, 40);                   // 235-274 nome do pagador
  r += alpha(t.sacado_endereco, 40);          // 275-314 endereço
  r += alpha('', 12);                         // 315-326 1ª mensagem
  r += num(t.sacado_cep_pref, 5);             // 327-331 CEP
  r += num(t.sacado_cep_suf, 3);              // 332-334 sufixo do CEP
  // 335-394 sacador/avalista (o cedente): doc em 15 (335-349) + 2 brancos + nome em 43 (352-394)
  r += cedDoc ? (num(cedDoc, 15) + '  ' + alpha(t.cedente, 43)) : alpha('', 60);
  r += num(seq, 6);                           // 395-400 sequencial do registro
  return r;
}

// Registro de mensagem (tipo 2) — frase impressa no boleto (ex.: juros após o vencimento).
// Layout da Cuper/Bradesco: '2' + mensagem(365) + carteira(3)+agência(5)+conta(7)+dvConta(1)
// + nosso número(11)+dv(1) + sequencial(6).
function mensagem(cfg, t, msg, seq) {
  const nn = num(t.nosso_numero, 11);
  const dv = dvNossoNumero(cfg.carteira, nn);
  // mensagem impressa: maiúsculas, sem acento, mantém o "%" (diferente de alpha, que o remove)
  let txt = String(msg || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toUpperCase().replace(/[^0-9A-Z %\-.,/]/g, ' ').slice(0, 365);
  txt = txt + ' '.repeat(365 - txt.length);
  let r = '2' + txt;
  r += num(cfg.carteira, 3) + num(cfg.agencia, 5) + num(cfg.conta, 7) + num(cfg.conta_dv, 1) + nn + String(dv);
  r += num(seq, 6);
  return r;
}

// Trailer (registro tipo 9)
function trailer(seqUltimo) {
  return '9' + ' '.repeat(393) + num(seqUltimo, 6);
}

// Gera o conteúdo completo da remessa.
// cfg: banco_config; titulos: array com {id, nosso_numero, numero_doc, dt_vencimento, valor_boleto,
//      dt_emissao, sacado, sacado_doc, sacado_endereco, sacado_cep_pref, sacado_cep_suf}
function gerarRemessa(cfg, titulos, dataGeracao, seqRemessa) {
  const linhas = [];
  linhas.push(header(cfg, dataGeracao, seqRemessa));
  let seq = 2;
  const msg = cfg.mensagem1 || '';
  for (const t of titulos) {
    linhas.push(detalhe(cfg, t, seq)); seq++;
    // só os boletos novos (entrada, ocorrência 01) levam a mensagem; instruções (baixa etc.) não
    const ocor = /^\d{2}$/.test(t.ocorrencia || '') ? t.ocorrencia : '01';
    if (ocor === '01' && msg) { linhas.push(mensagem(cfg, t, msg, seq)); seq++; }
  }
  linhas.push(trailer(seq));
  // valida tamanho de cada registro
  for (const l of linhas) if (l.length !== 400) throw new Error('registro CNAB com ' + l.length + ' posições (esperado 400)');
  return linhas.join('\r\n') + '\r\n';
}

module.exports = { gerarRemessa, header, detalhe, trailer, num, alpha, ddmmaa, cent };
