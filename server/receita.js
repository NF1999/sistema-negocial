'use strict';
// Consulta dados públicos de um CNPJ na Receita (via BrasilAPI).
// Envia só o CNPJ (identificador público da empresa) ao serviço — nenhum dado do usuário.
// Devolve {cnpj, nome, nome_fantasia, email, telefone, endereco, cep, cidade, uf, situacao}
// ou {error, status} — nunca lança.
// textos de cadastro sempre em MAIÚSCULAS (padrão do sistema)
function up(v) { return String(v || '').toLocaleUpperCase('pt-BR'); }
async function consultaCnpj(cnpj, timeoutMs) {
  const digits = String(cnpj || '').replace(/\D/g, '');
  if (digits.length !== 14) return { error: 'CNPJ deve ter 14 dígitos', status: 400 };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 12000);
  try {
    const r = await fetch('https://brasilapi.com.br/api/cnpj/v1/' + digits, {
      signal: ctrl.signal, headers: { 'User-Agent': 'sistema-negocial/1.0', 'Accept': 'application/json' }
    });
    if (r.status === 404) return { error: 'CNPJ não encontrado na Receita', status: 404 };
    if (!r.ok) return { error: 'Receita indisponível (' + r.status + ')', status: 502 };
    const d = await r.json();
    const end = [
      [d.descricao_tipo_de_logradouro, d.logradouro].filter(Boolean).join(' '),
      d.numero, d.complemento, d.bairro,
      [d.municipio, d.uf].filter(Boolean).join(' - '),
      d.cep ? ('CEP ' + String(d.cep).replace(/\D/g, '').replace(/^(\d{5})(\d{3})$/, '$1-$2')) : ''
    ].filter(function (x) { return x && String(x).trim(); }).join(', ');
    const tel = (d.ddd_telefone_1 || '').toString().trim();
    return {
      cnpj: digits.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5'),
      nome: up(d.razao_social),
      nome_fantasia: up(d.nome_fantasia),
      email: (d.email || '').toLowerCase(),
      telefone: tel,
      endereco: up(end),
      cep: String(d.cep || '').replace(/\D/g, '').slice(0, 8),
      cidade: up(d.municipio),
      uf: up(d.uf),
      situacao: d.descricao_situacao_cadastral || d.situacao_cadastral || ''
    };
  } catch (err) {
    const msg = (err && err.name === 'AbortError') ? 'Tempo esgotado ao consultar a Receita' : String(err.message || err);
    return { error: msg, status: 502 };
  } finally { clearTimeout(timer); }
}
module.exports = { consultaCnpj };
