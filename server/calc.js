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

// Feriados nacionais fixos (sempre valem, mesmo sem cadastro). Os demais (Carnaval,
// Sexta-feira Santa, Corpus Christi, municipais) vêm da tabela feriado (UTILITÁRIOS > Feriados).
const FERIADOS_FIXOS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'];
function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
function diaUtil(d, feriados) {
  if (d.getDay() === 0 || d.getDay() === 6) return false;
  const s = iso(d);
  if (FERIADOS_FIXOS.indexOf(s.slice(5)) >= 0) return false;
  return !(feriados && feriados.has(s));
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

module.exports = { r2, calcTitulo, vencEfetivo, diasEntre, diaUtil, carregaFeriados, FERIADOS_FIXOS };
