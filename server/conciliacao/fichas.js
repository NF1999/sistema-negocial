// Gera o arquivo "Fichas de Lançamento" (.docx) a partir do MODELO do Leo
// (server/conciliacao/modelo-fichas.docx): mesma tabela, fontes, bordas,
// margens e linha de recorte — 3 fichas por página. O modelo traz UMA ficha
// com marcadores {{NUM}}, {{DATA}}..., a linha de recorte e a quebra de página;
// aqui a ficha é repetida e os marcadores trocados pelos dados de cada lançamento.
const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');
const { valorExtenso, dataExtenso } = require('./extenso');
const { fmtM } = require('../moeda');

const MODELO = path.join(__dirname, 'modelo-fichas.docx');

function esc(s) {
  return (s == null ? '' : String(s)).replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}
function bancoCab(banco) {
  return /ita/i.test(banco || '')
    ? 'NEGOCIAL FACTORING LTDA  ·  Itaú (341)  ·  Ag. 4710  ·  C/C 0097826-5'
    : 'NEGOCIAL FACTORING LTDA  ·  Bradesco (237)  ·  Ag. 3593  ·  C/C 40.711-9';
}

// separa o document.xml do modelo em: cabeçalho, ficha, recorte, quebra, rodapé
function partes(xml) {
  const ib = xml.indexOf('<w:body>') + 8;
  const it0 = xml.indexOf('<w:tbl>', ib);
  const it1 = xml.indexOf('</w:tbl>', it0) + 8;
  const is = xml.indexOf('<w:sectPr', it1);
  const resto = xml.slice(it1, is);
  const ip = resto.indexOf('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
  return {
    head: xml.slice(0, ib),
    ficha: xml.slice(it0, it1),
    corte: resto.slice(0, ip),
    quebra: resto.slice(ip),
    tail: xml.slice(is),
  };
}

function preenche(tpl, f) {
  const v = {
    BANCO: bancoCab(f.banco),
    NUM: f.num,
    DATA: dataExtenso(f.data),
    VALOR: 'R$ ' + fmtM(f.valor),
    EXTENSO: '(' + valorExtenso(f.valor) + ')',
    TIPO: f.tipo || '',
    DCTO: f.dcto || '-',
    CATEGORIA: f.labelFicha || String(f.categoria || '').toUpperCase(),
    DESCRICAO: f.descricao || '',
  };
  return tpl.replace(/\{\{([A-Z]+)\}\}/g, (m, k) => esc(v[k] != null ? v[k] : ''));
}

async function gerarFichasDocx(fichas) {
  const zip = await JSZip.loadAsync(fs.readFileSync(MODELO));
  const p = partes(await zip.file('word/document.xml').async('string'));
  const corpo = [];
  fichas.forEach((f, i) => {
    if (i > 0) corpo.push(i % 3 === 0 ? p.quebra : p.corte);
    corpo.push(preenche(p.ficha, f));
  });
  zip.file('word/document.xml', p.head + corpo.join('') + p.tail);
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

module.exports = { gerarFichasDocx };
