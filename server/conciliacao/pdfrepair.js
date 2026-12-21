// O site do Bradesco às vezes entrega o extrato como DOIS PDFs colados num
// arquivo só (o extrato "cru" e, logo depois, a mesma cópia com o rodapé
// "Folha x/y"). O índice (xref) do fim do arquivo aponta posições contadas a
// partir do segundo PDF, e o leitor reclama "bad XRef entry".
// Aqui separamos pelo cabeçalho %PDF- e ficamos com o ÚLTIMO documento
// completo (é ele que o startxref do fim do arquivo descreve).

// cópia com memória própria e do tamanho exato (o leitor de PDF antigo do
// pdf-parse se perde com Buffer que é "janela" de um bloco maior)
function copia(b) { const c = Buffer.alloc(b.length); b.copy(c); return c; }

function separaPdfs(buf) {
  const partes = [];
  const marca = Buffer.from('%PDF-');
  let i = buf.indexOf(marca);
  while (i >= 0) {
    const prox = buf.indexOf(marca, i + 5);
    partes.push(copia(buf.subarray(i, prox >= 0 ? prox : buf.length)));
    i = prox;
  }
  return partes;
}

function completo(p) { return /%%EOF\s*$/.test(p.subarray(Math.max(0, p.length - 64)).toString('latin1')); }

// Devolve o buffer pronto para ler (o próprio conteúdo, se já for um PDF só).
function consertaPdf(buf) {
  if (!Buffer.isBuffer(buf)) return buf;
  const partes = separaPdfs(buf);
  if (partes.length <= 1) return copia(buf);
  const bons = partes.filter(completo);
  return bons.length ? bons[bons.length - 1] : partes[partes.length - 1];
}

module.exports = { consertaPdf, separaPdfs };
