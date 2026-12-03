'use strict';
// Parser de PDF de duplicata (texto extraído pelo pdf-parse).
// Testado com os formatos "duplicata clássica" (Maciez) e "orçamento" (Excelta/Universo).
// Retorna { formato, cedente_doc, sacado_doc, sacado_nome, titulos:[{numero,valor,venc}] }.

function onlyDigits(s) { return String(s || '').replace(/\D/g, ''); }
function parseNum(s) { return parseFloat(String(s).replace(/\./g, '').replace(',', '.')) || 0; }
function allCnpjs(t) {
  const re = /(\d{2}[.\s]?\d{3}[.\s]?\d{3}[\/\s]?\d{4}[-\s]?\d{2})/g; let m; const out = [];
  while ((m = re.exec(t))) { const d = onlyDigits(m[1]); if (d.length === 14 && out.indexOf(d) < 0) out.push(d); }
  return out;
}
function dmy2iso(s) { const m = String(s).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); return m ? m[3] + '-' + m[2] + '-' + m[1] : ''; }
function dmInferIso(dm, emiYear) {
  const m = String(dm).match(/^(\d{2})\/(\d{2})(?:\/(\d{4}))?$/); if (!m) return '';
  return (m[3] || String(emiYear || new Date().getFullYear())) + '-' + m[2] + '-' + m[1];
}

// DANFE: o emitente sai da chave de acesso (44 dígitos: posições 7-20 = CNPJ, 26-34 = nº da NF),
// o sacado é o bloco DESTINATÁRIO/REMETENTE e as duplicatas vêm do quadro FATURA/DUPLICATA.
const DOC_RE = /(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2}|\d{3}\.\d{3}\.\d{3}-\d{2})/;
function parseDanfe(t) {
  if (!/DANFE/i.test(t) && !/NOTA FISCAL ELETR/i.test(t)) return null;
  const km = t.match(/(?:\d{4}[ .]?){10}\d{4}/g) || [];
  const chave = km.map(onlyDigits).find(d => d.length === 44 && /^\d{2}\d{4}\d{14}55/.test(d)) ||
                km.map(onlyDigits).find(d => d.length === 44);
  if (!chave) return null;
  const out = { formato: 'danfe', cedente_doc: chave.slice(6, 20), sacado_doc: null, sacado_nome: '', titulos: [] };
  const nNF = String(parseInt(chave.slice(25, 34), 10) || '');

  // destinatário: do cabeçalho DESTINATÁRIO até o quadro seguinte
  const di = t.search(/DESTINAT[ÁA]RIO\s*\/\s*REMETENTE/i);
  if (di >= 0) {
    let fim = t.slice(di).search(/FATURA|C[ÁA]LCULO DO IMPOSTO/i);
    const bloco = t.slice(di, fim > 0 ? di + fim : di + 1500);
    const linhas = bloco.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = 0; i < linhas.length; i++) {
      const m = linhas[i].match(DOC_RE); if (!m) continue;
      const doc = onlyDigits(m[1]); if (doc === out.cedente_doc) continue;
      out.sacado_doc = doc;
      let nome = linhas[i].slice(0, m.index).trim();
      if (!nome || /NOME|RAZ[ÃA]O|CNPJ/i.test(nome)) nome = '';
      out.sacado_nome = nome;
      break;
    }
  }
  if (!out.sacado_nome) { // canhoto: "Destinatário: NOME ENDEREÇO..."
    const cm = t.match(/Destinat[áa]rio:\s*\n?\s*([^\n]+)/i);
    if (cm) out.sacado_nome = cm[1].replace(/\s+(AVENIDA|AV\.?|RUA|R\.|ESTRADA|ROD(OVIA)?\.?|PRA[ÇC]A|TRAVESSA|ALAMEDA|LOTEAMENTO)\s.*$/i, '').trim();
  }
  if (!out.sacado_doc) { const outros = allCnpjs(t).filter(c => c !== out.cedente_doc); out.sacado_doc = outros[0] || null; }

  // duplicatas: "<nº><dd/mm/aaaa>[R$] <valor>" repetido (o pdf-parse cola os campos)
  const fi = t.search(/FATURA/i);
  if (fi >= 0) {
    let fim = t.slice(fi).search(/C[ÁA]LCULO DO IMPOSTO/i);
    const bloco = t.slice(fi, fim > 0 ? fi + fim : fi + 1500).replace(/FATURA\s*\/?\s*DUPLICATAS?/ig, ' ')
      .replace(/N[ÚU]MERO|VENCIMENTO|VALOR|VENC\.?|N[ºo°]\.?/ig, ' ');
    const re = /([0-9A-Za-z\-\/]*?)\s*(\d{2}\/\d{2}\/\d{4})\s*(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2})/g; let m;
    while ((m = re.exec(bloco))) {
      const nDup = m[1].replace(/^[-\/]+|[-\/]+$/g, '');
      out.titulos.push({ numero: nDup ? (nNF ? nNF + '-' + nDup : nDup) : nNF, valor: parseNum(m[3]), venc: dmy2iso(m[2]) });
    }
  }
  if (!out.titulos.length) { // à vista / sem quadro de fatura: um título com o total da nota
    const vt = t.match(/VALOR TOTAL DA NOTA[\s\S]{0,200}?(\d{1,3}(?:\.\d{3})*,\d{2})\s*(?:\n|$)/i);
    out.titulos.push({ numero: nNF, valor: vt ? parseNum(vt[1]) : 0, venc: '' });
  }
  return out;
}

function parseDuplicataText(raw) {
  const t = String(raw || '').replace(/\r/g, '');
  const cnpjs = allCnpjs(t);
  const out = { formato: 'generico', cedente_doc: null, sacado_doc: null, sacado_nome: '', titulos: [] };

  // ---- DANFE (PDF de NF-e): emitente = cedente, destinatário = sacado, FATURA/DUPLICATA = títulos ----
  const danfe = parseDanfe(t);
  if (danfe) return danfe;

  // ---- Formato duplicata clássica (ex.: Maciez) ----
  if (/N[ºo]\s*DE\s*ORDEM/i.test(t) && /RECONHE[ÇC]/i.test(t)) {
    out.formato = 'duplicata';
    const sm = t.match(/SACADO:\s*(?:\d+\s*-\s*)?(.+)/i); if (sm) out.sacado_nome = sm[1].trim();
    const sd = t.match(/CPF\/CNPJ:\s*([\d.\/-]+)/i); if (sd) out.sacado_doc = onlyDigits(sd[1]);
    // "<venc>\nVENCIMENTO\nVALOR\n<ordem><valorDup><valorFatura>" (valores colados)
    const re = /(\d{2}\/\d{2}\/\d{4})\s+VENCIMENTO\s+VALOR\s+(\d{4,}-\d{2})([\d.]+,\d{2})([\d.]+,\d{2})/gi; let m;
    while ((m = re.exec(t))) out.titulos.push({ numero: m[2], valor: parseNum(m[3]), venc: dmy2iso(m[1]) });
    out.cedente_doc = cnpjs.filter(c => c !== out.sacado_doc)[0] || cnpjs[0] || null;
    return out;
  }

  // ---- Formato orçamento (ex.: Excelta/Universo) ----
  if (/Condi[çc][ãa]o de pagamento/i.test(t) && /Tipo de pagamento/i.test(t)) {
    out.formato = 'orcamento';
    const nm = t.match(/Nome \/ Raz[ãa]o Social\s*\n?\s*(.+)/i); if (nm) out.sacado_nome = nm[1].trim();
    const sd = t.match(/CNPJ \/ CPF\s*\n?\s*([\d.\/-]+)/i); if (sd) out.sacado_doc = onlyDigits(sd[1]);
    const emi = t.match(/Emiss[ãa]o\s*\n?\s*\d{2}\/\d{2}\/(\d{4})/i); const emiYear = emi ? emi[1] : null;
    const num = t.match(/N[úu]mero\s*\n?\s*(\d+)/i); const numero = num ? num[1] : '';
    const vb = t.match(/Vencimento\s*Valor\s*Tipo de pagamento\s*\n?\s*(\d{2}\/\d{2}(?:\/\d{4})?)\s*([\d.]+,\d{2})/i);
    if (vb) out.titulos.push({ numero, valor: parseNum(vb[2]), venc: dmInferIso(vb[1], emiYear) });
    out.cedente_doc = cnpjs.filter(c => c !== out.sacado_doc)[0] || null;
    return out;
  }

  // ---- Fallback genérico ----
  out.sacado_doc = cnpjs[1] || null;
  out.cedente_doc = cnpjs[0] || null;
  const datas = (t.match(/\d{2}\/\d{2}\/\d{4}/g) || []); const vals = (t.match(/[\d.]+,\d{2}/g) || []);
  const n = Math.min(datas.length, vals.length);
  for (let i = 0; i < n; i++) out.titulos.push({ numero: '', valor: parseNum(vals[i]), venc: dmy2iso(datas[i]) });
  return out;
}

module.exports = { parseDuplicataText };
