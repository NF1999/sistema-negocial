'use strict';
// Parser de PDF de duplicata (texto extraído pelo pdf-parse).
// Testado com os formatos "duplicata clássica" (Maciez), "orçamento" (Excelta/Universo) e "pedido" (Analise Clean).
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
// mesmo documento, mas tolerante a erros de leitura pela imagem (OCR): vírgula no lugar do ponto, espaços soltos
const DOC_OCR_RE = /(\d{2}\s?[.,]\s?\d{3}\s?[.,]\s?\d{3}\s?\/\s?\d{4}\s?-\s?\d{2}|\d{3}\s?[.,]\s?\d{3}\s?[.,]\s?\d{3}\s?-\s?\d{2})/;
function docValido(d) { // dígitos verificadores de CNPJ/CPF
  d = onlyDigits(d);
  if (d.length === 14) {
    if (/^(\d)\1+$/.test(d)) return false;
    const dv = (n) => { const w = n === 12 ? [5,4,3,2,9,8,7,6,5,4,3,2] : [6,5,4,3,2,9,8,7,6,5,4,3,2]; let s = 0;
      for (let i = 0; i < n; i++) s += +d[i] * w[i]; const r = s % 11; return r < 2 ? 0 : 11 - r; };
    return dv(12) === +d[12] && dv(13) === +d[13];
  }
  if (d.length === 11) {
    if (/^(\d)\1+$/.test(d)) return false;
    const dv = (n) => { let s = 0; for (let i = 0; i < n; i++) s += +d[i] * (n + 1 - i); const r = (s * 10) % 11; return r === 10 ? 0 : r; };
    return dv(9) === +d[9] && dv(10) === +d[10];
  }
  return false;
}
// Dados de contato do destinatário (para completar o cadastro do sacado): endereço, bairro, CEP,
// cidade, UF, telefone, inscrição estadual e e-mail. Funciona com o texto colado do pdf-parse
// ("AV X, 3591PITUBA40280-000" / "SALVADOR(71)2104-6927BA") e com o do OCR (campos separados por espaço).
const UFS = 'AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO';
function dadosDestinatario(linhas) {
  const d = {};
  const sem = (l) => l.replace(/\d{2}\/\d{2}\/\d{4}/g, ' ').replace(/\d{2}:\d{2}(:\d{2})?/g, ' ').replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim();
  const em = linhas.join(' ').match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/); if (em) d.email = em[0].toLowerCase();
  const iCep = linhas.findIndex(l => /\d{2}\.?\d{3}\s?-\s?\d{3}/.test(sem(l)) && !/CNPJ|CPF/i.test(l) && !DOC_OCR_RE.test(l));
  if (iCep >= 0) {
    const l = sem(linhas[iCep]); const m = l.match(/(\d{2})\.?(\d{3})\s?-\s?(\d{3})/);
    d.cep = m[1] + m[2] + m[3];
    const antes = l.slice(0, m.index).trim();
    // "LOGRADOURO, Nº" + bairro (o pdf-parse cola o bairro logo depois do número)
    const sp = antes.match(/^(.*?,\s*(?:S\/N|SN|\d+(?:\s[A-Za-zÀ-ú](?=\s))?))\s*(?:-\s*)?([A-Za-zÀ-ú].*)?$/i);
    const prev = iCep > 0 ? sem(linhas[iCep - 1]) : '';
    const prevEhEnd = prev && !/NOME|RAZ[ÃA]O|ENDERE|BAIRRO|MUNIC|CNPJ|CPF/i.test(prev) && !DOC_OCR_RE.test(prev);
    if (sp) { d.logradouro = sp[1].trim(); if (sp[2]) d.bairro = sp[2].trim(); }
    else if (prevEhEnd) { d.logradouro = prev; if (antes) d.bairro = antes; } // endereço longo quebrou em 2 linhas
    else if (antes) d.logradouro = antes;
    // linha da cidade: "CIDADE [fone] UF [IE]"
    for (let k = iCep + 1; k < Math.min(linhas.length, iCep + 4); k++) {
      const c = sem(linhas[k]); if (/MUNIC|FONE|INSCRI/i.test(c)) continue;
      const cm = c.match(new RegExp('^(.+?)\\s*(\\(?\\d{2}\\)?\\s?\\d{4,5}\\s?-?\\s?\\d{4})?\\s*(' + UFS + ')\\s*([\\d.\\/-]*|ISENTO)\\s*$', 'i'));
      if (!cm) continue;
      d.cidade = cm[1].replace(/\(?\d{2}\)?\s?\d{4,5}\s?-?\s?\d{4}/g, ' ').replace(/\s+/g, ' ').trim(); d.uf = cm[3].toUpperCase();
      if (!cm[2]) { const t1 = cm[1].match(/\(?\d{2}\)?\s?\d{4,5}\s?-?\s?\d{4}/); if (t1) cm[2] = t1[0]; } // 2 telefones: fica o 1º
      if (cm[2]) { const t = onlyDigits(cm[2]); if (t.length >= 10) d.telefone = t; }
      if (cm[4] && onlyDigits(cm[4]).length >= 5) d.ie = onlyDigits(cm[4]); else if (/ISENTO/i.test(cm[4] || '')) d.ie = 'ISENTO';
      break;
    }
  }
  if (!d.telefone) { const tm = linhas.map(sem).join(' ').match(/\(\d{2}\)\s?\d{4,5}-?\d{4}/); if (tm) d.telefone = onlyDigits(tm[0]); }
  ['logradouro', 'bairro', 'cidade'].forEach(k => { if (d[k]) d[k] = d[k].replace(/\s+/g, ' ').toLocaleUpperCase('pt-BR'); });
  return d;
}
// DANFE em que cada rótulo vem numa linha e o valor na linha de baixo (ex.: ACBr/FortesReport):
// "ENDEREÇO\nAV X, 1741\nMUNICÍPIO\nSALVADOR\n..." -> lê valor pelo rótulo
const ROTULO_RE = /^(NOME\s*\/\s*RAZ[ÃA]O SOCIAL|ENDERE[ÇC]O|BAIRRO\s*\/\s*DISTRITO|BAIRRO|MUNIC[ÍI]PIO|FONE\s*\/\s*FAX|FONE|UF|CEP|CNPJ\s*\/\s*CPF|INSCRI[ÇC][ÃA]O ESTADUAL|DATA D[AE] .*|HORA D[AE] .*)$/i;
function valorRotulo(linhas, re) {
  const i = linhas.findIndex(l => re.test(l));
  if (i < 0 || i + 1 >= linhas.length) return '';
  const v = linhas[i + 1].trim();
  return ROTULO_RE.test(v) ? '' : v;
}
function dadosRotulados(linhas) {
  const end = valorRotulo(linhas, /^ENDERE[ÇC]O$/i);
  if (!end) return null;
  const d = { logradouro: end };
  const b = valorRotulo(linhas, /^BAIRRO(\s*\/\s*DISTRITO)?$/i); if (b) d.bairro = b;
  const c = valorRotulo(linhas, /^MUNIC[ÍI]PIO$/i); if (c) d.cidade = c;
  const uf = valorRotulo(linhas, /^UF$/i); if (new RegExp('^(' + UFS + ')$', 'i').test(uf)) d.uf = uf.toUpperCase();
  const cep = onlyDigits(valorRotulo(linhas, /^CEP$/i)); if (cep.length === 8) d.cep = cep;
  const f = onlyDigits(valorRotulo(linhas, /^FONE(\s*\/\s*FAX)?$/i)); if (f.length >= 10) d.telefone = f;
  const ie = valorRotulo(linhas, /^INSCRI[ÇC][ÃA]O ESTADUAL$/i);
  if (/ISENTO/i.test(ie)) d.ie = 'ISENTO'; else if (onlyDigits(ie).length >= 5) d.ie = onlyDigits(ie);
  const em = linhas.join(' ').match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/); if (em) d.email = em[0].toLowerCase();
  ['logradouro', 'bairro', 'cidade'].forEach(k => { if (d[k]) d[k] = d[k].replace(/\s+/g, ' ').toLocaleUpperCase('pt-BR'); });
  return d;
}
// CNPJ/CPF com um dígito a mais (o OCR às vezes lê "21." como "271."): tenta tirar um dígito e fica
// com o único resultado de dígito verificador válido
const DOC_OCR_LARGO_RE = /(\d{2,3}\s?[.,]\s?\d{3}\s?[.,]\s?\d{3,4}\s?\/\s?\d{4,5}\s?-\s?\d{2})/;
function consertaDoc(txt) {
  const d = onlyDigits(txt);
  if (docValido(d)) return d;
  if (d.length === 15) {
    const ok = new Set();
    for (let i = 0; i < 15; i++) { const c = d.slice(0, i) + d.slice(i + 1); if (docValido(c)) ok.add(c); }
    if (ok.size === 1) return [...ok][0];
  }
  return null;
}
// chave de acesso (44 dígitos): o OCR pode pôr espaço em qualquer lugar; vale a que tem modelo 55 e
// dígito verificador certo
function chaveValida(k) {
  if (!/^\d{44}$/.test(k)) return false;
  let s = 0, w = 2; for (let i = 42; i >= 0; i--) { s += +k[i] * w; w = w === 9 ? 2 : w + 1; }
  const r = s % 11; const dv = r < 2 ? 0 : 11 - r; return dv === +k[43];
}
function achaChave(t) {
  const runs = (t.match(/\d[\d .]{40,80}\d/g) || []).map(onlyDigits).filter(d => d.length >= 44);
  let fraca = null;
  for (const d of runs) for (let i = 0; i + 44 <= d.length; i++) {
    const k = d.slice(i, i + 44); if (k.slice(20, 22) !== '55') continue;
    if (chaveValida(k)) return k; if (!fraca && d.length === 44) fraca = k;
  }
  return fraca;
}
function parseDanfe(t) {
  if (!/DANFE/i.test(t) && !/NOTA FISCAL ELETR/i.test(t)) return null;
  const chave = achaChave(t);
  if (!chave) return null;
  const nNF = String(parseInt(chave.slice(25, 34), 10) || '');
  const out = { formato: 'danfe', nNF, cedente_doc: chave.slice(6, 20), sacado_doc: null, sacado_nome: '', titulos: [] };

  // destinatário: do cabeçalho DESTINATÁRIO até o quadro seguinte
  const di = t.search(/DESTINAT[ÁA]RIO\s*\/\s*REMETENTE/i);
  if (di >= 0) {
    let fim = t.slice(di).search(/FATURA|C[ÁA]LCULO DO IMPOSTO/i);
    const bloco = t.slice(di, fim > 0 ? di + fim : di + 1500);
    const linhas = bloco.split('\n').map(l => l.trim()).filter(Boolean);
    for (let i = 0; i < linhas.length; i++) {
      let m = null, doc = null;
      for (const re of [DOC_OCR_LARGO_RE, DOC_RE, DOC_OCR_RE]) {
        const mm = linhas[i].match(re); if (!mm) continue;
        const dd = consertaDoc(mm[1]); if (dd && dd !== out.cedente_doc) { m = mm; doc = dd; break; }
      }
      if (!m) continue;
      out.sacado_doc = doc;
      let nome = linhas[i].slice(0, m.index).trim();
      nome = nome.replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim();
      if (!nome || /NOME|RAZ[ÃA]O|CNPJ/i.test(nome)) nome = '';
      out.sacado_nome = nome;
      break;
    }
    out.sacado_dados = dadosRotulados(linhas) || dadosDestinatario(linhas);
    if (!out.sacado_nome) { const nr = valorRotulo(linhas, /^NOME\s*\/\s*RAZ[ÃA]O SOCIAL$/i); if (nr && !DOC_OCR_RE.test(nr)) out.sacado_nome = nr.replace(/\s+/g, ' ').trim(); }
  }
  if (!out.sacado_nome) { // canhoto: "DEST. / REM.: NOME  -  VALOR TOTAL: ..."
    const dm = t.match(/DEST\.?\s*\/\s*REM\.?\s*:\s*([^\n]+?)\s+-\s+VALOR TOTAL/i); if (dm) out.sacado_nome = dm[1].trim();
  }
  if (!out.sacado_nome) { // canhoto: "Destinatário: NOME ENDEREÇO..."
    const cm = t.match(/Destinat[áa]rio:\s*\n?\s*([^\n]+)/i);
    if (cm) out.sacado_nome = cm[1].replace(/\s+(AVENIDA|AV\.?|RUA|R\.|ESTRADA|ROD(OVIA)?\.?|PRA[ÇC]A|TRAVESSA|ALAMEDA|LOTEAMENTO)\s.*$/i, '').trim();
  }
  if (!out.sacado_doc) { // fora do bloco: só CNPJ com dígito verificador certo e que não seja pedaço da chave
    const outros = allCnpjs(t).filter(c => c !== out.cedente_doc && chave.indexOf(c) < 0 && docValido(c));
    out.sacado_doc = outros[0] || null;
  }

  // duplicatas: "<nº><dd/mm/aaaa>[R$] <valor>" repetido (o pdf-parse cola os campos)
  let fi = t.search(/FATURA/i);
  if (fi < 0) fi = t.search(/(?:^|\n)\s*DUPLICATAS?\s*\n/i); // quadro só "DUPLICATAS" (sem a palavra FATURA)
  if (fi >= 0) {
    let fim = t.slice(fi).search(/C[ÁA]LCULO DO IMPOSTO/i);
    const bloco = t.slice(fi, fim > 0 ? fi + fim : fi + 1500).replace(/FATURA\s*\/?\s*DUPLICATAS?/ig, ' ').replace(/DUPLICATAS?/ig, ' ')
      .replace(/N[ÚU]MERO|VENCIMENTO|VALOR|VENC\.?|N[ºo°]\.?/ig, ' ').replace(/[|\[\]]/g, ' ');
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

// NFS-e (nota de serviço) impressa pelo WebISS (ex.: Prefeitura de Catu): prestador = cedente, tomador = sacado.
// O número grande do canto é uma imagem; ele sai da chave nacional de 50 dígitos: município (7), ambiente (1),
// tipo de inscrição (1), CNPJ/CPF (14), nº da NFS-e (13), ano/mês (4), código (9) e dígito verificador (1).
// A nota não traz vencimento: o título vem com o valor líquido e o vencimento a preencher.
function parseNfse(t) {
  if (!/NFS-?e/i.test(t)) return null;
  const ip = t.search(/PRESTADOR DE SERVI[ÇC]OS?/i), it = t.search(/TOMADOR DE SERVI[ÇC]OS?/i);
  if (ip < 0 || it < ip) return null;
  const fim = t.slice(it).search(/SERVI[ÇC]O PRESTADO|DESCRI[ÇC][ÃA]O DOS SERVI[ÇC]OS/i);
  const prestador = t.slice(ip, it), tomador = t.slice(it, fim > 0 ? it + fim : it + 1500);
  const docDe = (bloco) => {
    for (const re of [DOC_RE, DOC_OCR_RE]) { const m = bloco.match(re); const d = m && consertaDoc(m[1]); if (d) return d; }
    return null;
  };
  const out = { formato: 'nfse', cedente_doc: docDe(prestador), sacado_doc: docDe(tomador), sacado_nome: '', titulos: [] };
  if (!out.sacado_doc) return null;

  const linhas = tomador.split('\n').map(l => l.trim()).filter(Boolean);
  const abaixoDe = (re) => { const i = linhas.findIndex(l => re.test(l)); return i >= 0 ? (linhas[i + 1] || '') : ''; };
  const nome = abaixoDe(/^Nome\s*\/\s*Raz[ãa]o Social$/i);
  if (!/^CPF|^CNPJ/i.test(nome)) out.sacado_nome = nome.replace(/\s+/g, ' ');

  // contato do tomador: "RUA EXEMPLO, 10 - CENTRO - CEP: 40000-000 - Salvador - BA"
  const dd = {};
  const em = tomador.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/); if (em) dd.email = em[0].toLowerCase();
  const tel = tomador.match(/\(\d{2}\)\s?\d{4,5}-?\d{4}/); if (tel) dd.telefone = onlyDigits(tel[0]);
  const end = abaixoDe(/^Endere[çc]o$/i).match(new RegExp('^(.+?)\\s*-\\s*CEP:?\\s*(\\d{2})\\.?(\\d{3})-?(\\d{3})\\s*-\\s*(.+?)\\s*-\\s*(' + UFS + ')$', 'i'));
  if (end) {
    const k = end[1].lastIndexOf(' - ');
    dd.logradouro = (k > 0 ? end[1].slice(0, k) : end[1]).trim();
    if (k > 0) dd.bairro = end[1].slice(k + 3).trim();
    dd.cep = end[2] + end[3] + end[4]; dd.cidade = end[5]; dd.uf = end[6].toUpperCase();
    ['logradouro', 'bairro', 'cidade'].forEach(c => { if (dd[c]) dd[c] = dd[c].replace(/\s+/g, ' ').toLocaleUpperCase('pt-BR'); });
  }
  if (Object.keys(dd).length) out.sacado_dados = dd;

  // nº: o WebISS põe o ano na frente (2026000001226 = nota 1226)
  const ch = t.match(/Chave de Acesso[^\d\n]*\n?\s*(\d{50})(?!\d)/i);
  if (ch) {
    const n = ch[1].slice(23, 36), ano = '20' + ch[1].slice(36, 38);
    out.nNF = String(parseInt(n.startsWith(ano) ? n.slice(4) : n, 10) || '');
  }

  // quadro VALORES: os dois últimos são "Valor Líquido" e "Valor Total" (o pdf-parse cola os números)
  const iv = t.search(/Valor L[íi]quido/i);
  let valor = 0;
  if (iv >= 0) {
    const resto = t.slice(iv), f = resto.search(/OUTRAS INFORMA[ÇC][ÕO]ES|Trib\. aprox/i);
    const vals = (f > 0 ? resto.slice(0, f) : resto.slice(0, 300)).match(/\d{1,3}(?:\.\d{3})*,\d{2}/g) || [];
    if (vals.length >= 2) valor = parseNum(vals[vals.length - 2]);
  }
  if (!(valor > 0) && !out.nNF) return null;
  out.titulos.push({ numero: out.nNF || '', valor, venc: '' });
  out.sem_vencimento = true;
  return out;
}

function parseDuplicataText(raw) {
  const t = String(raw || '').replace(/\r/g, '');
  const cnpjs = allCnpjs(t);
  const out = { formato: 'generico', cedente_doc: null, sacado_doc: null, sacado_nome: '', titulos: [] };

  // ---- NFS-e (nota de serviço, WebISS): prestador = cedente, tomador = sacado ----
  const nfse = parseNfse(t);
  if (nfse) return nfse;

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

  // ---- Formato orçamento / pedido (ex.: Excelta/Universo) ----
  // Funciona com o texto do PDF (pdf-parse: cabeçalho e valor em linhas separadas) e com o texto
  // do reconhecimento de imagem (OCR: cabeçalhos numa linha, valores na linha de baixo).
  if ((/Condi[çc][ãa]o de pagamento/i.test(t) && /Tipo de pagamento/i.test(t)) || /Peso (bruto|l[íi]quido)/i.test(t)) {
    out.formato = 'orcamento';
    return parseOrcamento(t, out);
  }

  // ---- Pedido com lista de itens (ex.: Analise Clean): "Número Emissão Validade Entrega Condição de
  // pagamento", tabela "Item Código Descrição do produto ... Vl. total" e o total embaixo ----
  const ped = parsePedidoItens(t);
  if (ped) return ped;

  // ---- Pedido com quadro "Parcelamento" (ex.: Embalimp): "Cliente: NOME", "CNPJ: ..." e linhas
  // "Parcela Vencimento Nº do documento Valor" -> "01/01 30/12/2026 5803 R$ 315,21" ----
  const parc = parsePedidoParcelamento(t);
  if (parc) return parc;

  // ---- Fallback genérico ----
  out.sacado_doc = cnpjs[1] || null;
  out.cedente_doc = cnpjs[0] || null;
  const datas = (t.match(/\d{2}\/\d{2}\/\d{4}/g) || []); const vals = (t.match(/[\d.]+,\d{2}/g) || []);
  const n = Math.min(datas.length, vals.length);
  for (let i = 0; i < n; i++) out.titulos.push({ numero: '', valor: parseNum(vals[i]), venc: dmy2iso(datas[i]) });
  return out;
}

function parseOrcamento(t, out) {
  const lines = t.split('\n');
  // nº do pedido e emissão: "8724 03/12/2026 ..." (OCR) ou "Número\n8724" / "Emissão\n03/12/2026" (PDF)
  let numero = '', emissao = '';
  const ln = t.match(/(?:^|\n)\s*(\d{3,})\s+(\d{2}\/\d{2}\/\d{4})/);
  if (ln) { numero = ln[1]; emissao = dmy2iso(ln[2]); }
  if (!numero) { const m = t.match(/N[úu]mero\s*\n\s*(\d+)/i); if (m) numero = m[1]; }
  if (!emissao) { const m = t.match(/Emiss[ãa]o\s*\n?\s*(\d{2}\/\d{2}\/\d{4})/i); if (m) emissao = dmy2iso(m[1]); }
  // documentos formatados (evita confundir código de barras com CNPJ)
  const docs = []; const reDoc = new RegExp(DOC_RE.source, 'g'); let m;
  while ((m = reDoc.exec(t))) { const d = onlyDigits(m[1]); if (!docs.some(x => x.d === d)) docs.push({ d, pos: m.index, txt: m[1] }); }
  const razPos = t.search(/Raz[ãa]o Social/i);
  let sac = razPos >= 0 ? docs.find(x => x.pos > razPos) : null;
  if (!sac) sac = docs.length >= 2 ? docs[1] : docs[0];
  if (sac) {
    out.sacado_doc = sac.d;
    // nome: o que vem antes do CNPJ na mesma linha (OCR); tira a repetição do nome fantasia
    const line = lines.find(l => l.includes(sac.txt)) || '';
    let nome = line.slice(0, line.indexOf(sac.txt)).replace(/[|]/g, ' ').trim();
    const w = nome.split(/\s+/); const k = w.indexOf(w[0], 1); if (w.length > 2 && k > 1) nome = w.slice(0, k).join(' ');
    if (nome.length > 2) out.sacado_nome = nome;
  }
  if (!out.sacado_nome) {
    const nm = t.match(/Nome \/ Raz[ãa]o Social\s*\n?\s*(.+)/i);
    if (nm && !/fantasia|cnpj|cpf/i.test(nm[1])) out.sacado_nome = nm[1].trim();
    else { // OCR: "Nome / Razão Social Nome Fantasia" e, na linha de baixo, "RAZÃO RAZÃO" (nome repetido no fantasia)
      const n2 = t.match(/Nome \/ Raz[ãa]o Social[^\n]*Fantasia[^\n]*\n\s*([^\n]+)/i);
      if (n2 && !DOC_OCR_RE.test(n2[1]) && /[A-Za-zÀ-ú]{3}/.test(n2[1])) {
        let nome = n2[1].replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim();
        const w = nome.split(' '); const k = w.indexOf(w[0], 1); if (w.length > 2 && k > 1) nome = w.slice(0, k).join(' ');
        out.sacado_nome = nome;
      }
    }
  }
  const ced = docs.find(x => x !== sac && x.d.length === 14);
  out.cedente_doc = ced ? ced.d : ((t.match(/CNPJ[^\d\n]{0,6}(\d{14})/i) || [])[1] || null);
  // parcelas: depois de "Tipo de pagamento", linhas "02/01 1.784,10 Boleto"
  const tp = t.search(/Tipo de pagamento/i);
  if (tp >= 0) {
    const resto = t.slice(tp); let p;
    const re2 = /(?:Tipo de pagamento|\n)\s*(\d{2}\/\d{2}(?:\/\d{4})?)\s*([\d.]+,\d{2})/gi;
    while ((p = re2.exec(resto))) out.titulos.push({ numero, valor: parseNum(p[2]), venc: vencInfer(p[1], emissao) });
  }
  // pedido sem condição de pagamento (sem vencimento): um título pelo total, vencimento a preencher
  if (!out.titulos.length) {
    let total = 0;
    const pb = lines.findIndex(l => /Peso (bruto|l[íi]quido)/i.test(l));
    for (let i = (pb >= 0 ? pb : lines.length) - 1; i >= 0; i--) {
      const v = lines[i].match(/^\s*([\d.]+,\d{2})\s*$/); if (v) { total = parseNum(v[1]); break; }
    }
    if (total > 0) { out.titulos.push({ numero, valor: total, venc: '' }); out.sem_vencimento = true; }
  }
  return out;
}
// Pedido de venda com tabela de itens e "Condição de pagamento" só com datas/prazos (sem valor por parcela).
// Ex. (OCR): "3101 07/12/2026 07/12/2026 07/12/2026 07/01" = nº, emissão, validade, entrega, condição.
// O valor do pedido (total dos itens) é dividido igualmente entre as parcelas da condição.
function parsePedidoItens(t) {
  const temItens = /Descri[çc][ãa]o do produto/i.test(t) && /V[lIi1]\.?\s*total/i.test(t);
  const cab = t.match(/(?:^|\n)\s*(\d{3,})\s+(\d{2}\/\d{2}\/\d{4})((?:\s+\d{2}\/\d{2}\/\d{4}){0,3})[ \t]*([^\n]*)/);
  // texto do PDF (rótulo e valor em linhas separadas): "Número\n3101" / "Emissão\n07/12/2026"
  const lNum = t.match(/N[úu]mero\s*\n\s*(\d{3,})\s*\n/i), lEmi = t.match(/Emiss[ãa]o\s*\n?\s*(\d{2}\/\d{2}\/\d{4})/i);
  if (!temItens || (!cab && !(lNum && lEmi))) return null;
  const out = { formato: 'pedido', cedente_doc: null, sacado_doc: null, sacado_nome: '', titulos: [] };
  const lines = t.split('\n');
  const numero = cab ? cab[1] : lNum[1], emissao = dmy2iso(cab ? cab[2] : lEmi[1]);
  const posCab = cab ? cab.index : lNum.index;
  let cond = cab ? cab[4].trim() : '';
  if (!cond) { const cm = t.match(/Condi[çc][ãa]o de pagamento\s*\n?\s*([^\n]*)/i); if (cm) cond = cm[1].trim(); }

  // documentos (tolerante a OCR) com dígito verificador certo: o 1º é o emitente (cedente), o seguinte o cliente (sacado)
  const docs = []; const re = new RegExp(DOC_OCR_LARGO_RE.source + '|' + DOC_OCR_RE.source, 'g'); let m;
  while ((m = re.exec(t))) { const txt = m[1] || m[2]; const d = consertaDoc(txt); if (d && !docs.some(x => x.d === d)) docs.push({ d, pos: m.index, txt }); }
  const ced = docs.find(x => x.pos < posCab) || docs[0];
  const sac = docs.find(x => x !== ced && x.pos > posCab) || docs.find(x => x !== ced);
  if (ced) out.cedente_doc = ced.d;
  if (sac) {
    out.sacado_doc = sac.d;
    const line = lines.find(l => l.includes(sac.txt)) || '';
    let nome = line.slice(0, line.indexOf(sac.txt)).replace(/[|]/g, ' ').replace(/\s+/g, ' ').trim();
    if (/NOME|RAZ[ÃA]O|FANTASIA/i.test(nome)) nome = '';
    const w = nome.split(' '); const k = w.indexOf(w[0], 1); if (w.length > 2 && k > 1) nome = w.slice(0, k).join(' '); // tira o nome fantasia repetido
    if (nome.length > 2) out.sacado_nome = nome;
    // contato do cliente (só o que dá para ler com segurança; completa o cadastro só em campos vazios)
    const bloco = lines.slice(lines.indexOf(line), lines.findIndex(l => /Descri[çc][ãa]o do produto/i.test(l))).join('\n');
    const dd = {};
    const cep = bloco.match(/\b(\d{2})\.?(\d{3})-(\d{3})\b/); if (cep) dd.cep = cep[1] + cep[2] + cep[3];
    const tel = bloco.match(/\(\d{2}\)\s?\d{4,5}-?\d{4}/); if (tel) dd.telefone = onlyDigits(tel[0]);
    const em = bloco.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/); if (em) dd.email = em[0].toLowerCase();
    const uf = bloco.match(new RegExp('\\s(' + UFS + ')\\s*$', 'm')); if (uf) dd.uf = uf[1];
    if (Object.keys(dd).length) out.sacado_dados = dd;
  }
  if (!out.sacado_nome) {
    const nm = t.match(/Nome \/ Raz[ãa]o Social\s*\n?\s*(.+)/i);
    if (nm && !/fantasia|cnpj|cpf/i.test(nm[1])) out.sacado_nome = nm[1].trim();
  }

  // total: valor sozinho na linha depois da tabela; se não achar, soma dos "Vl. total" dos itens
  const iTab = lines.findIndex(l => /Descri[çc][ãa]o do produto/i.test(l));
  let total = 0, soma = 0;
  for (let i = iTab + 1; i < lines.length; i++) {
    const so = lines[i].match(/^\s*(\d{1,3}(?:\.\d{3})*,\d{2})\s*$/); if (so) { total = parseNum(so[1]); break; }
    const it = lines[i].match(/^\s*\d{1,3}\s.*\s(\d{1,3}(?:\.\d{3})*,\d{2})\s*$/); if (it) soma += parseNum(it[1]);
  }
  if (!total) total = Math.round(soma * 100) / 100;
  if (!(total > 0)) return null;

  // condição de pagamento: datas "07/01" / "07/01 07/02" (dia/mês) ou prazos em dias "28/56/84", "30 60"
  let vencs = [];
  const valDM = (x) => { const p = x.split('/').map(Number); return p[0] >= 1 && p[0] <= 31 && p[1] >= 1 && p[1] <= 12; };
  const dms = cond.match(/^\d{2}\/\d{2}(?:\/\d{4})?(?:\s+\d{2}\/\d{2}(?:\/\d{4})?)*/);
  if (dms && dms[0].split(/\s+/).every(valDM)) vencs = dms[0].split(/\s+/).map(x => vencInfer(x, emissao));
  else {
    const dias = (cond.match(/^\d{1,3}(?:\s*[\/\s]\s*\d{1,3})*/) || [''])[0].split(/[\/\s]+/).filter(Boolean).map(Number);
    if (dias.length && emissao && dias.every((x, i) => i === 0 || x > dias[i - 1])) {
      vencs = dias.map(n => { const d = new Date(emissao + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); });
    }
  }
  if (!vencs.length) { out.titulos.push({ numero, valor: total, venc: '' }); out.sem_vencimento = true; return out; }
  const cent = Math.round(total * 100), n = vencs.length, base = Math.floor(cent / n);
  vencs.forEach((v, i) => out.titulos.push({ numero, valor: (i === n - 1 ? cent - base * (n - 1) : base) / 100, venc: v }));
  return out;
}
// Pedido/nota de venda simples com quadro "Parcelamento" (ex.: Embalimp, impresso pelo "Microsoft Print to PDF").
// O emitente (cedente) muitas vezes não tem CNPJ no papel: vai o nome do topo em cedente_nome para o sistema
// procurar no cadastro. Cliente = sacado. Cada linha do parcelamento vira um título (nº do documento da linha).
function parsePedidoParcelamento(t) {
  const ip = t.search(/Parcelamento/i);
  const ic = t.search(/Cliente\s*:/i);
  if (ip < 0 || ic < 0) return null;
  const out = { formato: 'pedido_parcelamento', cedente_doc: null, cedente_nome: '', sacado_doc: null, sacado_nome: '', titulos: [] };
  const lines = t.split('\n').map(l => l.trim());

  // parcelas: "01/01 30/12/2026 5803 R$ 315,21" (OCR) ou "01/0130/12/20265803R$ 315,21" (pdf-parse cola os campos)
  const bloco = t.slice(ip);
  const re = /(\d{1,3})\s*\/\s*(\d{1,3})\s*(\d{2}\/\d{2}\/\d{4})\s*([0-9A-Za-z][0-9A-Za-z.\-\/]*?)?\s*R\$\s*(\d{1,3}(?:\.\d{3})*,\d{2})/g; let m;
  while ((m = re.exec(bloco))) out.titulos.push({ numero: (m[4] || '').trim(), valor: parseNum(m[5]), venc: dmy2iso(m[3]) });
  if (!out.titulos.length) { // sem quadro legível: um título pelo total, vencimento a preencher
    const tm = t.match(/Total a pagar\s*:?\s*(?:R\$\s*)?(\d{1,3}(?:\.\d{3})*,\d{2})/i);
    if (!tm) return null;
    out.titulos.push({ numero: '', valor: parseNum(tm[1]), venc: '' }); out.sem_vencimento = true;
  }

  // cliente (sacado): nome na linha "Cliente:", documento válido logo depois
  const nm = t.slice(ic).match(/Cliente\s*:\s*([^\n]+)/i);
  if (nm) out.sacado_nome = nm[1].replace(/\s+/g, ' ').trim();
  const re2 = new RegExp(DOC_OCR_LARGO_RE.source + '|' + DOC_OCR_RE.source, 'g'); let d;
  const docs = [];
  while ((d = re2.exec(t))) { const dd = consertaDoc(d[1] || d[2]); if (dd && !docs.some(x => x.d === dd)) docs.push({ d: dd, pos: d.index }); }
  const sac = docs.find(x => x.pos > ic) || null;
  if (sac) out.sacado_doc = sac.d;
  const ced = docs.find(x => x.pos < ic);
  if (ced) out.cedente_doc = ced.d;
  // nome do emitente: primeira linha de texto do topo (antes do cliente), sem endereço/telefone
  const topo = lines.slice(0, lines.findIndex(l => /Cliente\s*:/i.test(l)));
  const emi = topo.find(l => /[A-Za-zÀ-ú]{3}/.test(l) && !/^(AV|AV\.|AVENIDA|RUA|R\.|ROD|ESTRADA|TRAVESSA|PRA[ÇC]A|ALAMEDA|CNPJ|CPF|TEL|FONE)\b/i.test(l));
  if (emi) out.cedente_nome = emi.replace(/\s+/g, ' ').trim();

  // contato do cliente: "Endereço: LOGRADOURO, Nº - [COMPL] - BAIRRO - CIDADE - UF - CEP 00000-000", IE e e-mail
  const dd = {};
  const ie = t.match(/Inscri[çc][ãa]o estadual\s*:?\s*([\d.\/-]{5,}|ISENTO)/i);
  if (ie) dd.ie = /ISENTO/i.test(ie[1]) ? 'ISENTO' : onlyDigits(ie[1]);
  const em = t.slice(ic, ip).match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/); if (em) dd.email = em[0].toLowerCase();
  const tel = t.slice(ic, ip).match(/Telefones?\s*:?\s*([^\n]+)/i);
  if (tel) { const tm = tel[1].match(/\(?\d{2}\)?\s?\d{4,5}-?\d{4}/); if (tm && onlyDigits(tm[0]).length >= 10) dd.telefone = onlyDigits(tm[0]); }
  const en = t.slice(ic, ip).match(/Endere[çc]o\s*:\s*([^\n]+)/i);
  if (en) {
    let s = en[1];
    const cep = s.match(/(?:CEP\s*:?\s*)?(\d{2})\.?(\d{3})-?(\d{3})\s*$/i);
    if (cep) { dd.cep = cep[1] + cep[2] + cep[3]; s = s.slice(0, cep.index); }
    const partes = s.split(/\s+-(?:\s+-)*\s+|\s+-\s*$/).map(x => x.trim()).filter(Boolean);
    const iuf = partes.findIndex((x, i) => i > 0 && new RegExp('^(' + UFS + ')$', 'i').test(x));
    if (iuf > 0) {
      dd.uf = partes[iuf].toUpperCase();
      dd.cidade = partes[iuf - 1];
      if (iuf - 2 >= 1) dd.bairro = partes[iuf - 2];
      dd.logradouro = partes.slice(0, Math.max(1, iuf - 2)).join(' - ');
    } else if (partes.length) dd.logradouro = partes.join(' - ');
    ['logradouro', 'bairro', 'cidade'].forEach(k => { if (dd[k]) dd[k] = dd[k].replace(/\s+/g, ' ').toLocaleUpperCase('pt-BR'); });
  }
  if (Object.keys(dd).length) out.sacado_dados = dd;
  return out;
}
// "02/01" sem ano: usa o ano da emissão e, se cair antes da emissão, o ano seguinte
function vencInfer(dm, emissaoIso) {
  const full = String(dm).match(/^(\d{2})\/(\d{2})\/(\d{4})$/); if (full) return dmy2iso(dm);
  const m = String(dm).match(/^(\d{2})\/(\d{2})$/); if (!m) return '';
  const ano = emissaoIso ? Number(emissaoIso.slice(0, 4)) : new Date().getFullYear();
  let iso = ano + '-' + m[2] + '-' + m[1];
  if (emissaoIso && iso < emissaoIso) iso = (ano + 1) + '-' + m[2] + '-' + m[1];
  return iso;
}

module.exports = { parseDuplicataText };
