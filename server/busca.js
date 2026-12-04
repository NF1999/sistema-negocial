'use strict';
// Busca de sacado/cedente por qualquer parte do nome (pedido do Leo, 04/12/2026).
// Cada palavra digitada precisa aparecer em alguma posição do nome, em qualquer ordem,
// e pode estar incompleta: "SALVADOR BUSINES" acha "CONDOMINIO SALVADOR BUSINESS & FLAT".
// Ignora maiúsculas e acentos (f_busca, migração 055). Se o texto parece um CPF/CNPJ
// (só números e pontuação), procura também pelo documento, com ou sem pontuação.

function normaliza(s) {
  return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

// escapa os curingas do LIKE para o que foi digitado valer literalmente
function escLike(s) { return s.replace(/[\\%_]/g, (m) => '\\' + m); }

function palavras(q) {
  return normaliza(q).split(/\s+/).filter(Boolean);
}

// Monta a condição SQL. `p` é o array de parâmetros (recebe os valores com push).
// opts.nomes: colunas de nome (ex.: ['s.nome']) — cada palavra tem que estar em alguma delas.
// opts.docs: colunas de CPF/CNPJ (ex.: ['s.cpf_cnpj']).
// opts.extras: colunas comparadas com o texto inteiro (ex.: nº do documento, nosso número).
// Devolve '' se q estiver vazio; senão '( ... )'.
function condBusca(q, p, opts) {
  const texto = String(q || '').trim();
  if (!texto) return '';
  const nomes = opts.nomes || [];
  const docs = opts.docs || [];
  const extras = opts.extras || [];
  const ors = [];
  const ws = palavras(texto);
  if (nomes.length && ws.length) {
    const ands = ws.map((w) => {
      p.push('%' + escLike(w) + '%'); const i = p.length;
      return '(' + nomes.map((c) => `f_busca(${c}) like $${i}`).join(' or ') + ')';
    });
    ors.push('(' + ands.join(' and ') + ')');
  }
  const dig = texto.replace(/\D/g, '');
  if (docs.length && dig.length >= 3 && /^[\d.\-\/\s]+$/.test(texto)) {
    p.push('%' + dig + '%'); const i = p.length;
    docs.forEach((c) => ors.push(`f_busca_doc(${c}) like $${i}`));
  }
  if (extras.length) {
    p.push('%' + escLike(texto) + '%'); const i = p.length;
    extras.forEach((c) => ors.push(`${c} ilike $${i}`));
  }
  return ors.length ? '(' + ors.join(' or ') + ')' : '';
}

// Ordem para listas curtas (autocompletar): quem começa com o que foi digitado vem primeiro.
function ordemInicio(q, p, col) {
  const ws = palavras(q);
  if (!ws.length) return 'false';
  p.push(escLike(ws.join(' ')) + '%');
  return `(f_busca(${col}) like $${p.length})`;
}

module.exports = { condBusca, ordemInicio, normaliza };
