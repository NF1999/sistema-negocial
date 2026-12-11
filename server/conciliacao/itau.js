'use strict';
// Parser do extrato do Itaú Empresas (PDF "Lançamentos do período").
// Colunas: Data | Lançamentos | Razão Social | CNPJ/CPF | Valor (R$) | Saldo (R$).
// O pdf-parse junta as colunas sem separador, então aqui usamos o pdfjs com a
// posição X de cada texto e cortamos as colunas pelas posições do cabeçalho.
// Saída no mesmo formato do parser do Bradesco:
//   { saldoFinal, lancamentos: [{data, tipo, favorecido, doc, dcto, valor, credito, debito, saldo, banco}] }

function parseBR(s) { return parseFloat(String(s).replace(/\./g, '').replace(',', '.')); }
const r2 = (n) => Math.round(n * 100) / 100;

async function linhas(buffer) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer), verbosity: 0, disableFontFace: true }).promise;
  const out = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const pg = await doc.getPage(p);
    const tc = await pg.getTextContent();
    const rows = {};
    tc.items.forEach(i => {
      if (!i.str || !i.str.trim()) return;
      const y = Math.round(i.transform[5]);
      // junta itens com y muito próximo (até 2pt) na mesma linha
      const k = Object.keys(rows).find(v => Math.abs(+v - y) <= 2) || y;
      (rows[k] = rows[k] || []).push({ x: i.transform[4], s: i.str.trim() });
    });
    Object.keys(rows).sort((a, b) => b - a).forEach(y => out.push(rows[y].sort((a, b) => a.x - b.x)));
  }
  return out;
}

async function parseItau(buffer) {
  const ls = await linhas(buffer);
  const head = ls.find(l => l.some(c => /^Lançamentos$/i.test(c.s)) && l.some(c => /^Valor/i.test(c.s)));
  if (!head) throw new Error('Extrato do Itaú sem o cabeçalho "Data / Lançamentos / Valor"');
  const col = (re) => { const c = head.find(c => re.test(c.s)); return c ? c.x : null; };
  const xLanc = col(/^Lançamentos$/i), xRazao = col(/^Razão/i), xDoc = col(/^CNPJ/i), xValor = col(/^Valor/i), xSaldo = col(/^Saldo/i);
  const lancamentos = [];
  let saldoFinal = null;
  for (const l of ls) {
    if (!l.length || !/^\d{2}\/\d{2}\/\d{4}$/.test(l[0].s)) continue;
    const data = l[0].s;
    const pega = (de, ate) => l.filter(c => c.x >= de - 3 && (ate == null || c.x < ate - 3)).map(c => c.s).join(' ').trim();
    const tipo = pega(xLanc, xRazao);
    const razao = pega(xRazao, xDoc);
    const docu = pega(xDoc, xValor - 40);
    // números à direita: o que fica antes da coluna Saldo é o valor do lançamento
    const nums = l.filter(c => c.x >= xValor - 40 && /^-?[\d.]+,\d{2}$/.test(c.s));
    const valorTxt = nums.filter(c => c.x < xSaldo - 2).map(c => c.s)[0];
    const saldoTxt = nums.filter(c => c.x >= xSaldo - 2).map(c => c.s)[0];
    if (/^SALDO/i.test(tipo)) { if (saldoTxt && /SALDO TOTAL$/i.test(tipo)) saldoFinal = parseBR(saldoTxt); continue; }
    if (!valorTxt) continue;
    const v = parseBR(valorTxt);
    lancamentos.push({
      data, tipo, favorecido: razao, doc: docu, dcto: '', valor: r2(Math.abs(v)),
      credito: v > 0 ? r2(v) : 0, debito: v < 0 ? r2(-v) : 0, saldo: saldoTxt ? parseBR(saldoTxt) : null, banco: 'Itaú',
    });
  }
  return { saldoFinal, lancamentos };
}

module.exports = { parseItau };
