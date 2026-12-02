// Motor da conciliação (modelo NF 03): recebe os lançamentos do extrato e os
// borderôs do período, classifica cada débito em Despesa / Borderô / Saldo,
// casa pagamentos com borderôs, consome o Banco de Saldo em FIFO (do borderô
// mais antigo para o mais novo) e numera as fichas (AA/MM/SSS no mês).
//
// Entradas:
//   lancamentos: saída do parser (já filtrada ao período desejado).
//   borderosPeriodo: [{num, data 'YYYY-MM-DD', cliente, liquido, ded, transferido}]
//   poolInicial: [{num, data, cliente, restante}] borderôs com saldo disponível
//                no INÍCIO do período (fim do mês anterior), mais antigo primeiro.
//   aliases: [{re, cliente}] apelido do extrato -> nome do cliente.
//   forcaSaldo: [RegExp] favorecidos que são sempre pagos com saldo (nunca casam borderô).
//
// Saída: { fichas, utilizacoes, saldoFinal, novosBorderosSaldo, pendencias }

const { classifica } = require('./classificar');

function norm(s) {
  return (s || '').toString().toUpperCase()
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function r2(n) { return Math.round(n * 100) / 100; }
function diasEntre(a, b) { // a,b 'YYYY-MM-DD' -> dias (a-b)
  return Math.round((Date.parse(a) - Date.parse(b)) / 86400000);
}
function ddmmyy(d) { const p = d.split('-'); return p[2] + '/' + p[1] + '/' + p[0].slice(2); }
function ddmmyyyy(d) { const p = d.split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }

// favorecido do extrato -> nome canônico do cliente (ou null se não for cliente)
function achaCliente(fav, clientes, aliases) {
  const nf = norm(fav);
  if (!nf) return null;
  for (const a of (aliases || [])) if (a.re.test(fav)) return a.cliente;
  // casa por prefixo (o extrato trunca o nome em ~20 chars)
  let best = null;
  for (const c of clientes) {
    const nc = norm(c);
    if (nc === nf || nc.startsWith(nf) || nf.startsWith(nc)) {
      if (!best || norm(c).length > norm(best).length) best = c;
    }
  }
  return best;
}

// Casa o débito com um ou mais borderôs pelo VALOR TRANSFERIDO + DATA (janela de
// até 5 dias após o borderô). O nome do favorecido do extrato NÃO precisa bater
// com o cliente do borderô (o PIX costuma ir a um sacado/terceiro ligado ao
// cliente); quando o favorecido indica um cliente, ele é só desempate.
function casaBorderos(l, clienteDica, borderos) {
  const dataISO = l.dataISO || l.data;
  const alvo = r2(l.debito);
  const naJanela = b => b.transferido > 0 && !b._pago &&
    diasEntre(dataISO, b.data) >= 0 && diasEntre(dataISO, b.data) <= 5;
  // 1) um único borderô com transferido == débito (prefere o do cliente da dica)
  const iguais = borderos.filter(b => naJanela(b) && r2(b.transferido) === alvo);
  if (iguais.length) {
    if (clienteDica) {
      const mesmo = iguais.find(b => norm(b.cliente) === norm(clienteDica));
      if (mesmo) return [mesmo];
    }
    iguais.sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : (+a.num - +b.num));
    return [iguais[0]];
  }
  // 2) soma de borderôs do MESMO cliente (consecutivos por data) == débito
  if (clienteDica) {
    const cand = borderos.filter(b => naJanela(b) && norm(b.cliente) === norm(clienteDica))
      .sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : (+a.num - +b.num));
    for (let i = 0; i < cand.length; i++) {
      let soma = 0; const grupo = [];
      for (let j = i; j < cand.length; j++) {
        soma = r2(soma + cand[j].transferido); grupo.push(cand[j]);
        if (soma === alvo) return grupo.slice();
        if (soma > alvo) break;
      }
    }
  }
  return null;
}

// descrição da ficha de Borderô (usa o cliente do próprio borderô)
function descBordero(grupo, cliente) {
  cliente = cliente || (grupo[0] && grupo[0].cliente) || '';
  const porData = {};
  grupo.forEach(b => { (porData[b.data] = porData[b.data] || []).push(b.num); });
  const datas = Object.keys(porData).sort();
  const plural = grupo.length > 1 ? 'BORDERÔS' : 'BORDERÔ';
  if (datas.length === 1) {
    return `${plural} ${porData[datas[0]].join(', ')} DE ${ddmmyyyy(datas[0])} - ${cliente.toUpperCase()}.`;
  }
  const partes = datas.map(d => `${porData[d].join(', ')} (${ddmmyy(d)})`);
  return `${plural} ${partes.join(' E ')} - ${cliente.toUpperCase()}.`;
}

// descrição da ficha de Saldo (lista os borderôs consumidos, agrupados por data)
function descSaldo(consumidos) {
  const porData = {};
  consumidos.forEach(c => { (porData[c.data] = porData[c.data] || []).push(c.num); });
  const datas = Object.keys(porData).sort();
  if (datas.length === 1) {
    return `SALDO UTILIZADO DOS BORDERÔS ${porData[datas[0]].join(', ')} (${ddmmyy(datas[0])}).`;
  }
  const partes = datas.map(d => `${porData[d].join(', ')} (${ddmmyy(d)})`);
  return `SALDO UTILIZADO DOS BORDERÔS ${partes.join(' E ')}.`;
}

function processa({ lancamentos, borderosPeriodo, poolInicial, aliases, forcaSaldo, mesRef, periodoInicio }) {
  // periodoInicio ('YYYY-MM-DD'): só borderôs com data >= periodoInicio geram
  // saldo novo no pool. Borderôs anteriores (janela de casamento) já estão no
  // poolInicial e servem apenas para casar pagamentos (Borderô), sem recontar.
  const ini = periodoInicio || (mesRef + '-01');
  const clientes = [...new Set(borderosPeriodo.map(b => b.cliente).filter(Boolean))];
  // pool de saldo (FIFO por data, depois num). restante mutável.
  const pool = (poolInicial || []).map(b => ({ ...b, restante: r2(b.restante) }))
    .sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : (+a.num - +b.num));
  function addPool(b) {
    const ger = r2(Math.max(0, b.liquido) + (b.ded || 0) - (b.transferido || 0));
    if (ger > 0.004) {
      pool.push({ num: b.num, data: b.data, cliente: b.cliente, restante: ger });
      pool.sort((a, b2) => a.data < b2.data ? -1 : a.data > b2.data ? 1 : (+a.num - +b2.num));
    }
    return ger;
  }
  function consomeFIFO(valor) {
    let falta = r2(valor); const usados = [];
    for (const p of pool) {
      if (falta <= 0.004) break;
      if (p.restante <= 0.004) continue;
      const usa = r2(Math.min(p.restante, falta));
      p.restante = r2(p.restante - usa); falta = r2(falta - usa);
      usados.push({ num: p.num, data: p.data, valor: usa });
    }
    return { usados, falta: r2(falta) };
  }

  // agrupa por dia; processa dia a dia (registra borderôs do dia, depois débitos)
  const dias = [...new Set([
    ...borderosPeriodo.map(b => b.data),
    ...lancamentos.map(l => l.data && l.data.split('/').reverse().join('-')),
  ].filter(Boolean))].sort();

  // index lançamentos por data ISO
  function iso(dataBR) { if (!dataBR) return null; const p = dataBR.split('/'); return p[2] + '-' + p[1] + '-' + p[0]; }
  const porDiaLanc = {};
  lancamentos.forEach(l => { const d = iso(l.data); if (!d) return; (porDiaLanc[d] = porDiaLanc[d] || []).push(l); });
  const porDiaBord = {};
  borderosPeriodo.forEach(b => { (porDiaBord[b.data] = porDiaBord[b.data] || []).push(b); });

  const fichas = [], utilizacoes = [], pendencias = [];
  let seq = 0;
  const ano2 = mesRef.slice(2, 4), mes = mesRef.slice(5, 7);
  function numFicha() { seq++; return `${ano2}/${mes}/${String(seq).padStart(3, '0')}`; }

  for (const dia of dias) {
    // 1) registra borderôs do dia no pool (saldo gerado) — só os do período
    if (dia >= ini) (porDiaBord[dia] || []).forEach(addPool);
    // 2) processa débitos do dia (na ordem do extrato)
    for (const l of (porDiaLanc[dia] || [])) {
      l.dataISO = dia;
      const c = classifica(l);
      if (!c.gera) continue;
      const favExtrato = (l.favorecido || '').replace(/^DES:\s*/i, '').replace(/^DEST\.\s*/i, '');
      const base = { num: numFicha(), data: dia, valor: r2(l.debito), tipo: c.tipo, dcto: l.dcto, favExtrato };
      if (c.categoria === 'Despesa') {
        fichas.push({ ...base, categoria: 'Despesa', labelFicha: 'DESPESA', descricao: c.descricao, origem: '' });
        continue;
      }
      // cliente -> Borderô (casa por valor+data) ou Saldo
      const cliente = achaCliente(c.favorecido, clientes, aliases);
      const forca = (forcaSaldo || []).some(re => re.test(l.favorecido));
      let grupo = null;
      if (!forca) grupo = casaBorderos(l, cliente, borderosPeriodo);
      if (grupo) {
        grupo.forEach(b => { b._pago = true; });
        fichas.push({ ...base, categoria: 'Borderô', labelFicha: 'BORDERÔ',
          descricao: descBordero(grupo), origem: grupo.map(b => b.num).join(', ') });
      } else {
        const { usados, falta } = consomeFIFO(l.debito);
        usados.forEach(u => utilizacoes.push({ data: dia, ficha: base.num, valorFicha: base.valor, bordero: u.num, valorUtil: u.valor }));
        const bordsUnicos = [...new Set(usados.map(u => u.num))];
        fichas.push({ ...base, categoria: 'Saldo', labelFicha: 'BORDERÔ',
          descricao: usados.length ? descSaldo(usados) : 'SALDO UTILIZADO.',
          origem: `saldo de ${bordsUnicos.length} borderôs` });
        if (falta > 0.004) pendencias.push({ ficha: base.num, tipo: 'saldo insuficiente', valor: falta, favorecido: l.favorecido });
        if (!cliente) pendencias.push({ ficha: base.num, tipo: 'favorecido não identificado como cliente', favorecido: l.favorecido });
      }
    }
  }
  const saldoFinal = r2(pool.reduce((s, p) => s + Math.max(0, p.restante), 0));
  return { fichas, utilizacoes, saldoFinal, pendencias, pool };
}

module.exports = { processa, norm, achaCliente, casaBorderos, descBordero, descSaldo };
