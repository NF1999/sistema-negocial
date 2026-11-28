'use strict';
// Motor de cálculo do título — validado contra a Cuper (28/11): caso 10.000/30d/4%/1%/
// IOF 1,88% a.a./IOF adic 0,38%/despesa 6,50 -> fator 407,83, ad valorem 100,48,
// IOF 15,45, IOF adic 36,07, despesa 6,50, líquido 9.433,67. Cada parcela arredondada
// a centavos antes de somar (como a Cuper). Ad valorem é composto diário, igual ao fator.
// IOF adicional = 0,38% x (valor - fator - ad valorem).
function r2(x) { return Math.round((+x || 0) * 100) / 100; }

function calcTitulo(valor, dias, percDes, percAdv, iofAA, iofAdPct, desp) {
  valor = +valor || 0; dias = +dias || 0;
  var fator = valor * (Math.pow(1 + (+percDes || 0) / 100 / 30, dias) - 1);
  var adval = valor * (Math.pow(1 + (+percAdv || 0) / 100 / 30, dias) - 1);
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

// vencimento efetivo = vencimento + float, prorrogado p/ próximo dia útil (sáb/dom).
// (feriados dependem da tabela FERIADOS, ainda não migrada)
function vencEfetivo(venc, floatDias) {
  var d = new Date(venc + 'T00:00:00'); d.setDate(d.getDate() + (+floatDias || 0));
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() + 1);
  return d;
}
function diasEntre(base, dataFim) {
  return Math.round((dataFim - new Date(base + 'T00:00:00')) / 86400000);
}

module.exports = { r2, calcTitulo, vencEfetivo, diasEntre };
