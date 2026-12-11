// Gera o arquivo "Fichas de Lançamento" (.docx) — 3 fichas por página, Arial,
// com linha de recorte entre elas. Monta o OOXML e zipa com jszip.
const JSZip = require('jszip');
const { valorExtenso, dataExtenso } = require('./extenso');
const { fmtM } = require('../moeda');

function esc(s) {
  return (s == null ? '' : String(s)).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function money(v) {
  return fmtM(v);
}
// um parágrafo; opts: {bold, size(meio-pt*2), align, after(twips), color}
function P(runs, opts = {}) {
  opts = opts || {};
  const pPr = `<w:pPr>${opts.align ? `<w:jc w:val="${opts.align}"/>` : ''}` +
    `<w:spacing w:after="${opts.after != null ? opts.after : 0}" w:line="240" w:lineRule="auto"/>` +
    (opts.pageBreakBefore ? '<w:pageBreakBefore/>' : '') + `</w:pPr>`;
  const body = (Array.isArray(runs) ? runs : [runs]).map(r => {
    if (r.brk) return '<w:r><w:br/></w:r>';
    const rPr = `<w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/>` +
      (r.bold ? '<w:b/>' : '') + `<w:sz w:val="${r.size || opts.size || 20}"/>` +
      (r.color ? `<w:color w:val="${r.color}"/>` : '') + `</w:rPr>`;
    return `<w:r>${rPr}<w:t xml:space="preserve">${esc(r.t)}</w:t></w:r>`;
  }).join('');
  return `<w:p>${pPr}${body}</w:p>`;
}

function fichaParas(f) {
  const cab = /ita/i.test(f.banco || '')
    ? 'NEGOCIAL FACTORING LTDA  ·  Itaú (341)  ·  Ag. 4710  ·  C/C 97826-5'
    : 'NEGOCIAL FACTORING LTDA  ·  Bradesco (237)  ·  Ag. 3593  ·  C/C 40.711-9';
  const ps = [];
  ps.push(P([{ t: 'FICHA DE LANÇAMENTO BANCÁRIO', bold: true, size: 22 }], { after: 20 }));
  ps.push(P([{ t: cab, size: 16, color: '555555' }], { after: 60 }));
  ps.push(P([{ t: 'Nº ', bold: true, size: 18 }, { t: f.num, size: 18 }], { after: 20 }));
  ps.push(P([{ t: 'DATA  ', bold: true, size: 18 }, { t: dataExtenso(f.data), size: 18 }], { after: 20 }));
  ps.push(P([{ t: 'VALOR  ', bold: true, size: 18 }, { t: 'R$ ' + money(f.valor), size: 18, bold: true }], { after: 20 }));
  ps.push(P([{ t: 'POR EXTENSO  ', bold: true, size: 16 }, { t: '(' + valorExtenso(f.valor) + ')', size: 16 }], { after: 20 }));
  ps.push(P([{ t: 'TIPO  ', bold: true, size: 18 }, { t: f.tipo || '', size: 18 },
             { t: '      Nº DOCUMENTO  ', bold: true, size: 18 }, { t: f.dcto || '', size: 18 }], { after: 20 }));
  ps.push(P([{ t: 'CATEGORIA  ', bold: true, size: 18 }, { t: f.labelFicha || f.categoria.toUpperCase(), size: 18, bold: true }], { after: 40 }));
  ps.push(P([{ t: 'DESCRIÇÃO', bold: true, size: 16, color: '555555' }], { after: 10 }));
  ps.push(P([{ t: f.descricao || '', size: 18 }], { after: 60 }));
  ps.push(P([{ t: 'Anexos:  ☐ Comprovante   ☐ Relação de baixa   ☐ Borderô', size: 16, color: '555555' }], { after: 20 }));
  ps.push(P([{ t: 'Visto: ______________________', size: 16, color: '555555' }], { after: 0 }));
  return ps;
}
const CORTE = '✂ - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - - -';

function docXml(fichas) {
  const corpo = [];
  fichas.forEach((f, i) => {
    const naPagina = i % 3;
    const paras = fichaParas(f);
    if (naPagina === 0 && i > 0) paras[0] = paras[0].replace('<w:pPr>', '<w:pPr><w:pageBreakBefore/>');
    corpo.push(...paras);
    if (naPagina !== 2 && i < fichas.length - 1) {
      corpo.push(P([{ t: CORTE, size: 14, color: '999999' }], { after: 80, align: 'left' }));
    }
  });
  const sect = `<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>` +
    `<w:pgMar w:top="720" w:right="720" w:bottom="720" w:left="720" w:header="360" w:footer="360" w:gutter="0"/></w:sectPr>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:body>${corpo.join('')}${sect}</w:body></w:document>`;
}

async function gerarFichasDocx(fichas) {
  const zip = new JSZip();
  zip.file('[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>` +
    `<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>` +
    `</Types>`);
  zip.folder('_rels').file('.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>` +
    `</Relationships>`);
  const w = zip.folder('word');
  w.file('document.xml', docXml(fichas));
  w.file('styles.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">` +
    `<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Arial" w:hAnsi="Arial" w:cs="Arial"/><w:sz w:val="20"/></w:rPr></w:rPrDefault></w:docDefaults>` +
    `<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>` +
    `</w:styles>`);
  w.folder('_rels').file('document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { gerarFichasDocx };
