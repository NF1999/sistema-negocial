'use strict';
// Cálculo de boleto Bradesco (carteira 09, cobrança registrada) — regras conferidas
// com a implementação de referência BoletoNet e o padrão FEBRABAN.

function pad(v, n) { v = String(v == null ? '' : v).replace(/\D/g, ''); return v.length >= n ? v.slice(-n) : '0'.repeat(n - v.length) + v; }

// DV do nosso número: módulo 11 base 7 sobre carteira(2)+nossoNumero(11)=13 dígitos.
// resto 0 -> "0", resto 1 -> "P", senão 11-resto.
function dvNossoNumero(carteira, nossoNumero) {
  const s = pad(carteira, 2) + pad(nossoNumero, 11);
  let peso = 2, soma = 0;
  for (let i = s.length - 1; i >= 0; i--) { soma += parseInt(s[i], 10) * peso; peso = peso === 7 ? 2 : peso + 1; }
  const r = soma % 11;
  if (r === 0) return '0';
  if (r === 1) return 'P';
  return String(11 - r);
}

// DAC do código de barras: módulo 11 base 9 sobre os 43 dígitos; 0/10/11 -> 1.
function dacBarras(cod43) {
  let peso = 2, soma = 0;
  for (let i = cod43.length - 1; i >= 0; i--) { soma += parseInt(cod43[i], 10) * peso; peso = peso === 9 ? 2 : peso + 1; }
  const r = soma % 11; let dv = 11 - r;
  if (dv === 0 || dv === 10 || dv === 11) dv = 1;
  return String(dv);
}

// DV módulo 10 (campos da linha digitável)
function dvMod10(num) {
  let peso = 2, soma = 0;
  for (let i = num.length - 1; i >= 0; i--) { let p = parseInt(num[i], 10) * peso; if (p > 9) p = Math.floor(p / 10) + (p % 10); soma += p; peso = peso === 2 ? 1 : 2; }
  const r = soma % 10;
  return String(r === 0 ? 0 : 10 - r);
}

// Fator de vencimento FEBRABAN (base 07/10/1997 = 1000, com a virada de 21/02/2025)
function fatorVencimento(venc) {
  const base = Date.UTC(1997, 9, 7);
  const d = Date.UTC(venc.getFullYear(), venc.getMonth(), venc.getDate());
  const dias = Math.round((d - base) / 86400000);
  let f = dias + 1000;
  f = ((f - 1000) % 9000) + 1000;
  return pad(f, 4);
}

// valor em 10 dígitos (centavos, sem separador)
function valor10(valor) { return pad(Math.round(Number(valor) * 100), 10); }

// monta código de barras (44) e linha digitável (47 com pontos/espaço)
function montaBoleto(cfg, nossoNumero, valor, vencimento) {
  const banco = '237', moeda = '9';
  const campoLivre = pad(cfg.agencia, 4) + pad(cfg.carteira, 2) + pad(nossoNumero, 11) + pad(cfg.conta, 7) + '0'; // 25
  const fator = fatorVencimento(vencimento instanceof Date ? vencimento : new Date(String(vencimento) + 'T00:00:00'));
  const v10 = valor10(valor);
  const semDV = banco + moeda + fator + v10 + campoLivre; // 43
  const dac = dacBarras(semDV);
  const codigoBarras = banco + moeda + dac + fator + v10 + campoLivre; // 44

  const c1 = banco + moeda + campoLivre.slice(0, 5); const campo1 = c1 + dvMod10(c1);
  const c2 = campoLivre.slice(5, 15); const campo2 = c2 + dvMod10(c2);
  const c3 = campoLivre.slice(15, 25); const campo3 = c3 + dvMod10(c3);
  const campo4 = dac;
  const campo5 = fator + v10;
  const linhaDigitavel =
    campo1.slice(0, 5) + '.' + campo1.slice(5) + ' ' +
    campo2.slice(0, 5) + '.' + campo2.slice(5) + ' ' +
    campo3.slice(0, 5) + '.' + campo3.slice(5) + ' ' +
    campo4 + ' ' + campo5;

  return { codigoBarras, linhaDigitavel, campoLivre, fator, dac };
}

module.exports = { pad, dvNossoNumero, dacBarras, dvMod10, fatorVencimento, valor10, montaBoleto };
