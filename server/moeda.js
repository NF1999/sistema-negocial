// Formatador único de valores no servidor (mesma regra do /public/moeda.js): 1.500,00.
// Não depende do ICU/idioma do Node. Banco e CNAB continuam usando só números.
function fmtM(v) {
  let n = Number(v); if (!isFinite(n)) n = 0;
  const neg = n < 0; n = Math.round(Math.abs(n) * 100) / 100;
  const [i, d] = n.toFixed(2).split('.');
  return (neg && n ? '-' : '') + i.replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + d;
}
module.exports = { fmtM };
