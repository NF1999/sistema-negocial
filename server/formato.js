'use strict';
// Padrões de exibição do sistema (pedido do Leo, 03/12/2026):
//  - CPF  XXX.XXX.XXX-XX  e  CNPJ  XX.XXX.XXX/XXXX-XX  em telas, relatórios e PDFs.
//    No banco e no CNAB o documento fica só com os dígitos.
//  - Textos de cadastro (nome, endereço, cidade...) sempre em MAIÚSCULAS.
//    E-mail, senha, chave PIX, site e observações ficam como digitados.

function soDigitos(v) { return String(v == null ? '' : v).replace(/\D/g, ''); }

// formata CPF (11) / CNPJ (14); qualquer outra coisa volta como veio
function fmtDoc(v) {
  if (v == null || v === '') return v;
  const s = String(v);
  if (!/^[\d.\-\/\s]+$/.test(s)) return v; // não é só número (ex.: "isento")
  const d = soDigitos(s);
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4');
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5');
  return v;
}

// chaves das respostas da API que carregam CPF/CNPJ (numero_doc e tipo_doc NÃO entram)
const CHAVE_DOC = /^(cpf_cnpj|cpfcnpj|cnpj|cpf|doc)$|_(cpf_cnpj|cpfcnpj|cnpj|cpf|doc)$/;
const CHAVE_NAO = /^(numero_doc|tipo_doc|nosso_numero)$/;

function formataDocs(x, prof) {
  if (x == null || (prof || 0) > 12) return x;
  if (Array.isArray(x)) { for (let i = 0; i < x.length; i++) x[i] = formataDocs(x[i], (prof || 0) + 1); return x; }
  if (typeof x !== 'object' || x instanceof Date || Buffer.isBuffer(x)) return x;
  for (const k of Object.keys(x)) {
    const v = x[k];
    if ((typeof v === 'string' || typeof v === 'number') && CHAVE_DOC.test(k) && !CHAVE_NAO.test(k)) x[k] = fmtDoc(String(v));
    else if (v && typeof v === 'object') x[k] = formataDocs(v, (prof || 0) + 1);
  }
  return x;
}

// middleware: toda resposta JSON da API sai com CPF/CNPJ formatado
function docsNaResposta(req, res, next) {
  const orig = res.json.bind(res);
  res.json = function (body) {
    try { body = formataDocs(body); } catch (e) { /* nunca derruba a resposta */ }
    return orig(body);
  };
  next();
}

// campos de cadastro de pessoa que vão em MAIÚSCULAS
const CAMPOS_MAIUSC = ['nome', 'nome_fantasia', 'endereco', 'cidade', 'uf', 'socio_responsavel',
  'resp_financeiro_nome', 'fiador_nome', 'banco_nome', 'profissao', 'estado_civil', 'naturalidade',
  'nacionalidade', 'rg'];
function maiusc(v) { return (typeof v === 'string') ? v.toLocaleUpperCase('pt-BR') : v; }
// aplica as regras no corpo de um cadastro de pessoa (antes de gravar)
function normalizaPessoa(b) {
  if (!b || typeof b !== 'object') return b;
  for (const c of CAMPOS_MAIUSC) if (typeof b[c] === 'string') b[c] = maiusc(b[c]);
  for (const c of ['cpf_cnpj', 'resp_financeiro_cpf', 'fiador_cpf']) if (typeof b[c] === 'string') b[c] = soDigitos(b[c]);
  return b;
}

module.exports = { fmtDoc, soDigitos, formataDocs, docsNaResposta, normalizaPessoa, maiusc, CAMPOS_MAIUSC };
