'use strict';
// Motor de cálculo do título — validado contra a Cuper (28/11): caso 10.000/30d/4%/1%/
// IOF 1,88% a.a./IOF adic 0,38%/despesa 6,50 -> fator 407,83, ad valorem 100,48,
// IOF 15,45, IOF adic 36,07, despesa 6,50, líquido 9.433,67. Cada parcela arredondada
// a centavos antes de somar (como a Cuper). Ad valorem = taxa mensal capitalizada em 30 dias (não depende dos dias).
// IOF adicional = 0,38% x (valor - fator - ad valorem).
function r2(x) { return Math.round((+x || 0) * 100) / 100; }

function calcTitulo(valor, dias, percDes, percAdv, iofAA, iofAdPct, desp) {
  valor = +valor || 0; dias = +dias || 0;
  var fator = valor * (Math.pow(1 + (+percDes || 0) / 100 / 30, dias) - 1);
  // ad valorem: taxa do mês capitalizada em 30 dias, NÃO depende do prazo do título (conferido na Cuper,
  // borderô 64956: 0,20% -> 26,78 sobre 13.373,00; no caso de 30 dias dá o mesmo 100,48 de antes)
  var adval = valor * (Math.pow(1 + (+percAdv || 0) / 100 / 30, 30) - 1);
  var iof   = valor * (+iofAA || 0) / 100 / 365 * dias;
  var iofAd = (valor - fator - adval) * ((+iofAdPct || 0) / 100);
  desp = +desp || 0;
  fator = r2(fator); adval = r2(adval); iof = r2(iof); iofAd = r2(iofAd); desp = r2(desp);
  var iofTotal = r2(iof + iofAd); // a coluna valor_iof guarda IOF + IOF adicional
  return {
    fator: fator, adval: adval, iof: iof, iofAd: iofAd, iofTotal: iofTotal, desp: desp,
    liquido: r2(valor - fator - adval - iofTotal - desp)
  };
}

// Feriados fixos que sempre valem, mesmo sem cadastro: nacionais + Bahia (02/07) + Salvador
// (24/06 São João, 08/12 N. Sra. da Conceição da Praia). Os móveis (Carnaval seg/ter,
// Sexta-feira Santa, Corpus Christi) são calculados pela Páscoa. Outros vêm da tabela feriado
// (UTILITÁRIOS > Feriados).
const FERIADOS_FIXOS = ['01-01', '04-21', '05-01', '06-24', '07-02', '09-07', '10-12', '11-02', '11-15', '11-20', '12-08', '12-25'];
function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
const MOVEIS = {};
function feriadosMoveis(ano) {
  if (MOVEIS[ano]) return MOVEIS[ano];
  // Páscoa (algoritmo de Meeus/Jones/Butcher)
  const a = ano % 19, b = Math.floor(ano / 100), c = ano % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const mes = Math.floor((h + l - 7 * m + 114) / 31), dia = ((h + l - 7 * m + 114) % 31) + 1;
  const pasc = new Date(ano, mes - 1, dia);
  const rel = n => { const x = new Date(pasc); x.setDate(x.getDate() + n); return iso(x); };
  return (MOVEIS[ano] = new Set([rel(-48), rel(-47), rel(-2), rel(60)])); // Carnaval seg/ter, Sexta Santa, Corpus Christi
}
function diaUtil(d, feriados) {
  if (d.getDay() === 0 || d.getDay() === 6) return false;
  const s = iso(d);
  if (FERIADOS_FIXOS.indexOf(s.slice(5)) >= 0) return false;
  if (feriadosMoveis(d.getFullYear()).has(s)) return false;
  return !(feriados && feriados.has(s));
}
// Último dia útil ANTES de hoje ('AAAA-MM-DD'). Título só é vencido se dt_vencimento <= esse dia:
// vencimento em fim de semana/feriado só vence depois do próximo dia útil.
function ultimoUtilAntes(hojeS, feriados) {
  const x = new Date(String(hojeS).slice(0, 10) + 'T00:00:00');
  do { x.setDate(x.getDate() - 1); } while (!diaUtil(x, feriados));
  return iso(x);
}
function proxUtil(d, feriados) { while (!diaUtil(d, feriados)) d.setDate(d.getDate() + 1); return d; }
// Vencimento efetivo, como na Cuper (conferido no borderô 64956 de 03/12/2026):
// 1) o vencimento que cai em fim de semana/feriado é prorrogado para o próximo dia útil;
// 2) soma o float em DIAS ÚTEIS (conferido também no borderô 39574: venc 30/12 + float 3 = 05/01, 33 dias).
function vencEfetivo(venc, floatDias, feriados) {
  const d = proxUtil(new Date(String(venc).slice(0, 10) + 'T00:00:00'), feriados);
  let n = Math.max(0, Math.round(+floatDias || 0));
  while (n > 0) { d.setDate(d.getDate() + 1); if (diaUtil(d, feriados)) n--; }
  return d;
}
// carrega a tabela feriado como Set de 'AAAA-MM-DD' (q = função query do db)
async function carregaFeriados(q) {
  try { return new Set((await q(`select to_char(data,'YYYY-MM-DD') as d from feriado`)).rows.map(r => r.d)); }
  catch (e) { return new Set(); }
}
function diasEntre(base, dataFim) {
  return Math.round((dataFim - new Date(base + 'T00:00:00')) / 86400000);
}

module.exports = { r2, calcTitulo, vencEfetivo, diasEntre, diaUtil, ultimoUtilAntes, feriadosMoveis, carregaFeriados, FERIADOS_FIXOS };
