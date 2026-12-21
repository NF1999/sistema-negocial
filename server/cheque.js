'use strict';
// Cheques pela foto (pedido do Leo, 21/12/2026): o Geraldo lê a foto de um ou mais cheques,
// mostra os dados para conferir, cadastra o emitente como sacado e, se marcado, consulta o
// cheque na Serasa (Crednet com os dados do cheque: saber se está sustado).
//
// Linha CMC7 (a de baixo do cheque, fonte magnética): 30 dígitos em 3 campos
//   campo 1 (8):  banco(3) agência(4) DV2(1)          DV2 confere o campo 2
//   campo 2 (10): compensação(3) nº cheque(6) tipificação(1)
//   campo 3 (12): DV1(1) conta(10) DV3(1)            DV1 confere banco+agência, DV3 confere a conta
// Os DVs são módulo 10 (pesos 2,1 da direita; soma os algarismos do produto). Conferido com os
// dois cheques da foto do Leo (Caixa 104 e Banco do Brasil 001).

function m10(s) {
  let soma = 0; let w = 2;
  for (let i = s.length - 1; i >= 0; i--) {
    const p = Number(s[i]) * w;
    soma += p > 9 ? Math.floor(p / 10) + (p % 10) : p;
    w = w === 2 ? 1 : 2;
  }
  return (10 - (soma % 10)) % 10;
}

function dig(s) { return String(s == null ? '' : s).replace(/\D/g, ''); }

// Confere a CMC7 (30 dígitos) e separa os dados. Devolve null se os dígitos não fecham.
function cmc7(s) {
  const d = dig(s);
  if (d.length !== 30) return null;
  const c1 = d.slice(0, 8); const c2 = d.slice(8, 18); const c3 = d.slice(18, 30);
  if (Number(c1[7]) !== m10(c2)) return null;
  if (Number(c3[0]) !== m10(c1.slice(0, 7))) return null;
  if (Number(c3[11]) !== m10(c3.slice(1, 11))) return null;
  return {
    cmc7: d, banco: c1.slice(0, 3), agencia: c1.slice(3, 7), compensacao: c2.slice(0, 3),
    numero: c2.slice(3, 9), tipificacao: c2[9], conta: c3.slice(1, 11),
  };
}

function cpfOk(d) {
  if (!/^\d{11}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  for (const n of [9, 10]) {
    let s = 0; for (let i = 0; i < n; i++) s += Number(d[i]) * (n + 1 - i);
    if (((s * 10) % 11) % 10 !== Number(d[n])) return false;
  }
  return true;
}
function cnpjOk(d) {
  if (!/^\d{14}$/.test(d) || /^(\d)\1+$/.test(d)) return false;
  const w1 = [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]; const w2 = [6, ...w1];
  for (const [w, n] of [[w1, 12], [w2, 13]]) {
    let r = 0; for (let i = 0; i < n; i++) r += Number(d[i]) * w[i];
    r %= 11; r = r < 2 ? 0 : 11 - r;
    if (r !== Number(d[n])) return false;
  }
  return true;
}
function docOk(s) { const d = dig(s); return d.length === 11 ? cpfOk(d) : d.length === 14 ? cnpjOk(d) : false; }

// Num texto (OCR), acha uma CMC7 válida: qualquer janela de 30 dígitos seguidos que feche os 3 DVs.
function achaCmc7(texto) {
  for (const linha of String(texto || '').split(/\n/)) {
    const d = dig(linha.replace(/[oO]/g, '0').replace(/[lI|]/g, '1'));
    for (let i = 0; i + 30 <= d.length; i++) { const c = cmc7(d.slice(i, i + 30)); if (c) return c; }
  }
  return null;
}

// Arruma um cheque lido (IA ou OCR): confere CPF/CNPJ e CMC7, e completa banco/agência/nº pela CMC7.
function normaliza(c) {
  const x = {
    nome: String(c.nome || c.emitente || '').trim().toLocaleUpperCase('pt-BR'),
    cpf_cnpj: dig(c.cpf_cnpj),
    banco: dig(c.banco).slice(-3),
    agencia: dig(c.agencia),
    conta: String(c.conta || '').trim().toUpperCase(),
    numero: dig(c.numero),
    cmc7: dig(c.cmc7),
    valor: c.valor == null || c.valor === '' ? null : Number(c.valor),
    bom_para: /^\d{4}-\d{2}-\d{2}$/.test(String(c.bom_para || '')) ? c.bom_para : null,
    praca: String(c.praca || '').trim().toLocaleUpperCase('pt-BR'),
  };
  if (x.valor != null && !Number.isFinite(x.valor)) x.valor = null;
  const m = cmc7(x.cmc7);
  x.cmc7_ok = !!m;
  if (m) {
    if (!x.banco) x.banco = m.banco;
    if (!x.agencia) x.agencia = m.agencia;
    if (!x.numero) x.numero = m.numero;
    // a CMC7 conferida pelos dígitos vale mais que o que foi lido no alto do cheque
    if (x.banco !== m.banco || x.agencia.padStart(4, '0') !== m.agencia || x.numero.padStart(6, '0') !== m.numero) {
      x.aviso = 'Banco, agência ou nº lidos no alto do cheque não batem com a linha de baixo (CMC7). Usei os da CMC7.';
      x.banco = m.banco; x.agencia = m.agencia; x.numero = m.numero;
    }
  }
  x.doc_ok = docOk(x.cpf_cnpj);
  return x;
}

// Leitura de reserva (sem IA): texto do OCR do navegador. Pega o que dá com segurança
// (CPF/CNPJ que fecham o dígito, CMC7 que fecha os DVs); o resto o Leo digita.
function doTexto(texto) {
  const t = String(texto || '');
  const docs = [];
  const re = /(\d{2}[.\s]?\d{3}[.\s]?\d{3}\s?\/?\s?\d{4}\s?-?\s?\d{2})|(\d{3}[.\s]?\d{3}[.\s]?\d{3}\s?-?\s?\d{2})/g;
  let m;
  while ((m = re.exec(t))) { const d = dig(m[0]); if (docOk(d) && !docs.includes(d)) docs.push(d); }
  const cmcs = [];
  for (const linha of t.split(/\n/)) { const c = achaCmc7(linha); if (c && !cmcs.find((y) => y.cmc7 === c.cmc7)) cmcs.push(c); }
  const n = Math.max(docs.length, cmcs.length, 1);
  const out = [];
  for (let i = 0; i < n; i++) out.push(normaliza({ cpf_cnpj: docs[i] || '', cmc7: cmcs[i] ? cmcs[i].cmc7 : '' }));
  return out;
}

const PEDIDO_IA = `Esta é a foto de um ou mais cheques brasileiros. Para CADA cheque da foto, extraia:
- nome: nome do emitente (titular da conta) impresso no cheque
- cpf_cnpj: CPF ou CNPJ do emitente impresso no cheque (só dígitos)
- banco: código do banco (3 dígitos), agencia, conta (como impressa, com dígito), numero: nº do cheque
- cmc7: a linha de números da fonte magnética no rodapé do cheque, SÓ os 30 dígitos, na ordem, sem símbolos
- valor: valor em reais escrito no campo R$ (número com ponto decimal, ex.: 3506.62)
- bom_para: data escrita no cheque no formato AAAA-MM-DD
- praca: cidade escrita junto da data, se houver
Se algum campo não estiver legível, use "". Não invente dígitos.
Responda SÓ com JSON, sem texto em volta, no formato {"cheques":[{...}]}.`;

// Lê a foto com a IA (Claude vê a imagem). client = SDK da Anthropic já com a chave.
async function leFotoIA(client, modelo, base64, mime) {
  const resp = await client.messages.create({
    model: modelo,
    max_tokens: 4000,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: mime, data: base64 } },
      { type: 'text', text: PEDIDO_IA },
    ] }],
  });
  const txt = (resp.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  const js = txt.slice(txt.indexOf('{'), txt.lastIndexOf('}') + 1);
  let lidos = [];
  try { lidos = JSON.parse(js).cheques || []; } catch (e) { throw new Error('a IA não devolveu os dados no formato esperado'); }
  return { cheques: lidos.map(normaliza), usage: resp.usage || {}, modelo: resp.model || modelo };
}

module.exports = { cmc7, achaCmc7, normaliza, doTexto, leFotoIA, docOk, m10 };
