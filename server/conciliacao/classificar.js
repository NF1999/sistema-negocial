// Classificação de cada lançamento do extrato para a conciliação (modelo NF 03).
//
// Três categorias de FICHA: Despesa, Borderô, Saldo.
// Não geram ficha: créditos, tarifas/tar bancárias, encargos, devoluções de
// cheque, rendimentos (RENTAB), resgates/aplicações automáticas e o SALDO ANTERIOR.
//
// - Despesa: favorecido conhecido (tributos, serviços, fornecedores fixos).
//   A regra devolve a DESCRIÇÃO padrão da ficha.
// - Cliente (cedente/sacado do sistema, ou apelido ligado a um cliente): vira
//   Borderô (se casar com um borderô do período) ou Saldo (motor decide).
//
// A decisão Borderô x Saldo depende dos borderôs do período e é feita no motor;
// aqui só marcamos "cliente" e deixamos a descrição para o motor montar.

// ---- Lançamentos que NÃO geram ficha -------------------------------------
const IGNORAR_TIPO = [
  /^TARIFA\b/i, /^TAR\b/i, /^CESTA\b/i, /\bTAR\.?\b/i,
  /ENCARGO/i, /\bJUROS\b/i, /\bMULTA\b/i, /\bIOF\b/i,
  /RENTAB/i, /APLIC/i, /RESGATE/i, /INVEST/i,
  /DEVOL/i, /ESTORNO/i, /^DEV\s+CH/i, /^EST\s+DEP/i, /SALDO ANTERIOR/i, /SALDO INVEST/i,
];
function geraFicha(l) {
  if (l.credito > 0 || !(l.debito > 0)) return false;           // só débitos
  const t = (l.tipo || '') + ' ' + (l.favorecido || '');
  return !IGNORAR_TIPO.some(re => re.test(t));
}

// ---- Tipo da ficha a partir do lançamento do extrato ----------------------
function tipoFicha(l) {
  const t = (l.tipo || '').toUpperCase();
  const f = (l.favorecido || '').toUpperCase();
  if (/INTERNET --|DARF|GPS|DAS\b|TRIBUTO|RECEITA FEDERAL|P\.?M\.?|PREF|ESOCIAL|FGTS|GARE|IPTU/.test(f)) return 'Guia/Tributo';
  if (/SISPAG/.test(t) || /SISPAG/.test(f)) return 'SISPAG';
  if (/PIX/.test(t)) return 'PIX';
  if (/TED|DOC\b|TRANSF/.test(t)) return 'Transf. CC';
  if (/PAGTO ELETRON|COBRANCA|BOLETO/.test(t)) return 'Boleto';
  return 'Transf. CC';
}

// ---- Regras de DESPESA (favorecido -> descrição da ficha) -----------------
// Cada regra: { re: RegExp no favorecido do extrato, desc: texto da ficha }.
// Mantidas em ordem: a primeira que casar vence. Edite aqui para novos nomes.
const DESPESA = [
  { re: /HUPPERSYS|JOZADAK|CUPER/i,              desc: 'SISTEMA CUPER - HUPPERSYS TECNOLOGIA.' },
  { re: /SUL AMERICA/i,                          desc: 'PLANO DE SAÚDE - SUL AMÉRICA.' },
  { re: /MOWRY/i,                                desc: 'TELEFONE/INTERNET - MOWRY TELECOMUNICAÇÕES.' },
  { re: /RECEITA FEDERAL/i,                      desc: 'PAGAMENTO DE TRIBUTO FEDERAL - RECEITA FEDERAL.' },
  { re: /ESOCIAL|FGTS|DOC\.ARREC/i,             desc: 'PAGAMENTO DE TRIBUTO FEDERAL - RECEITA FEDERAL.' },
  { re: /P\.?M\.?\s*DE\s*CAMACARI|CAMACARI/i,    desc: 'PAGAMENTO DE TRIBUTO MUNICIPAL - PREFEITURA DE CAMAÇARI.' },
  { re: /P\.?M\.?\s*SALVADOR|PREF.*SALVADOR/i,   desc: 'PAGAMENTO DE TRIBUTO MUNICIPAL - PREFEITURA DE SALVADOR.' },
  { re: /COMPANHIA DE ELETRIC|COELBA/i,          desc: 'ENERGIA ELÉTRICA - COELBA.' },
  { re: /MONT ALEGRE/i,                          desc: 'HONORÁRIOS ADVOCATÍCIOS - MONT ALEGRE SOCIEDADE DE ADVOCACIA.' },
  { re: /ULISSES MORAIS/i,                       desc: 'HONORÁRIOS CONTÁBEIS - ULISSES MORAIS CALDAS.' },
  { re: /SPC\s*SERASA/i,                         desc: 'CONSULTAS SPC/SERASA.' },
  { re: /SERASA/i,                               desc: 'CONSULTAS SERASA.' },
  { re: /CENTRO EMPRESARIAL|CONDOMINIO|CONDOMÍNIO/i, desc: 'CONDOMÍNIO DA SALA - CENTRO EMPRESARIAL.' },
  { re: /PREDSERV/i,                             desc: 'MANUTENÇÃO PREDIAL - PREDSERV.' },
];

function classificaDespesa(favorecido) {
  const f = favorecido || '';
  for (const r of DESPESA) if (r.re.test(f)) return r.desc;
  return null;
}

// Limpa o favorecido do extrato tirando o sufixo de data "DD/MM" e o prefixo "DES: ".
function favLimpo(favorecido) {
  return (favorecido || '')
    .replace(/^DES:\s*/i, '')
    .replace(/\s+\d{2}\/(\d{2}(\/\d{2,4})?)?\s*$/, '')
    .trim();
}

// Classifica um lançamento. Retorna:
//   {gera:false}  -> não vira ficha
//   {gera:true, categoria:'Despesa', descricao, tipo}
//   {gera:true, categoria:'cliente', favorecido, tipo}  -> motor decide Borderô/Saldo
function classifica(l) {
  if (!geraFicha(l)) return { gera: false };
  const tipo = tipoFicha(l);
  const desp = classificaDespesa(l.favorecido);
  if (desp) return { gera: true, categoria: 'Despesa', descricao: desp, tipo };
  return { gera: true, categoria: 'cliente', favorecido: favLimpo(l.favorecido), tipo };
}

module.exports = { classifica, classificaDespesa, tipoFicha, geraFicha, favLimpo, DESPESA };
