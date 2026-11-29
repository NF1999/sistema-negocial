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

function parseDuplicataText(raw) {
  const t = String(raw || '').replace(/\r/g, '');
  const cnpjs = allCnpjs(t);
  const out = { formato: 'generico', cedente_doc: null, sacado_doc: null, sacado_nome: '', titulos: [] };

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
