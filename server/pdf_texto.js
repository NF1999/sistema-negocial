'use strict';
// Texto de um PDF para os leitores de duplicata/pedido/NF.
// 1º pdf-parse (motor antigo, rápido). Se ele recusar o arquivo (ex.: "bad XRef entry" em PDF salvo
// por cima / atualização incremental), tenta o pdfjs-dist atual, que reconstrói a tabela de
// referências. O texto sai montado do mesmo jeito do pdf-parse (quebra de linha quando muda a altura),
// para os leitores de server/duplicata.js funcionarem igual.
async function textoPdfjs(buf) {
  const pdfjs = require('pdfjs-dist/legacy/build/pdf.js');
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), disableFontFace: true, isEvalSupported: false, verbosity: 0 }).promise;
  let out = '';
  try {
    for (let p = 1; p <= doc.numPages; p++) {
      const page = await doc.getPage(p);
      const tc = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false });
      let lastY, text = '';
      for (const item of tc.items) {
        if (typeof item.str !== 'string') continue;
        if (lastY === item.transform[5] || !lastY) text += item.str; else text += '\n' + item.str;
        lastY = item.transform[5];
      }
      out += '\n\n' + text;
    }
  } finally { try { await doc.destroy(); } catch (e) { /* ignora */ } }
  return out;
}

async function textoDoPdf(buf) {
  try {
    const data = await require('pdf-parse')(new Uint8Array(buf)); // Uint8Array: ver conciliacao/parser.js
    return { text: data.text || '', motor: 'pdf-parse' };
  } catch (e1) {
    try { return { text: await textoPdfjs(buf), motor: 'pdfjs' }; }
    catch (e2) { const err = new Error(String(e1.message || e1)); err.semTexto = true; throw err; }
  }
}

module.exports = { textoDoPdf, textoPdfjs };
