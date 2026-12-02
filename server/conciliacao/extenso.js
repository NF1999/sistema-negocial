// Número e data por extenso (pt-BR) para as fichas de lançamento.
const UNI = ['', 'um', 'dois', 'três', 'quatro', 'cinco', 'seis', 'sete', 'oito', 'nove', 'dez',
  'onze', 'doze', 'treze', 'quatorze', 'quinze', 'dezesseis', 'dezessete', 'dezoito', 'dezenove'];
const DEZ = ['', '', 'vinte', 'trinta', 'quarenta', 'cinquenta', 'sessenta', 'setenta', 'oitenta', 'noventa'];
const CEM = ['', 'cento', 'duzentos', 'trezentos', 'quatrocentos', 'quinhentos', 'seiscentos',
  'setecentos', 'oitocentos', 'novecentos'];

function trio(n) { // 0..999
  if (n === 100) return 'cem';
  let s = '';
  const c = Math.floor(n / 100), d = Math.floor((n % 100) / 10), u = n % 10;
  if (c) s += CEM[c];
  const resto = n % 100;
  if (resto) {
    if (s) s += ' e ';
    if (resto < 20) s += UNI[resto];
    else { s += DEZ[d]; if (u) s += ' e ' + UNI[u]; }
  }
  return s;
}
// conector antes do último grupo: "e" quando o resto é < 100 ou centena exata.
function conector(resto) { return (resto < 100 || resto % 100 === 0) ? ' e ' : ' '; }

function inteiroExtenso(n) {
  n = Math.floor(n);
  if (n === 0) return 'zero';
  if (n < 1000) return trio(n);
  if (n < 1e6) {
    const mil = Math.floor(n / 1000), resto = n % 1000;
    const esq = (mil === 1) ? 'mil' : inteiroExtenso(mil) + ' mil';
    return resto === 0 ? esq : esq + conector(resto) + trio(resto);
  }
  const mi = Math.floor(n / 1e6), resto = n % 1e6;
  const esq = (mi === 1) ? 'um milhão' : inteiroExtenso(mi) + ' milhões';
  return resto === 0 ? esq : esq + conector(resto) + inteiroExtenso(resto);
}
function valorExtenso(v) {
  v = Math.round(v * 100) / 100;
  const reais = Math.floor(v);
  const cent = Math.round((v - reais) * 100);
  let s = '';
  if (reais > 0) s += inteiroExtenso(reais) + (reais === 1 ? ' real' : ' reais');
  if (cent > 0) {
    if (s) s += ' e ';
    s += inteiroExtenso(cent) + (cent === 1 ? ' centavo' : ' centavos');
  }
  if (!s) s = 'zero real';
  return s.toUpperCase();
}
const MESES = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto',
  'setembro', 'outubro', 'novembro', 'dezembro'];
function dataExtenso(iso) { // 'YYYY-MM-DD' -> "Salvador, 3 de novembro de 2026"
  const p = iso.split('-');
  return `Salvador, ${parseInt(p[2], 10)} de ${MESES[parseInt(p[1], 10) - 1]} de ${p[0]}`;
}

module.exports = { valorExtenso, dataExtenso, inteiroExtenso };
