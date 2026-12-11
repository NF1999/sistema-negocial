'use strict';
// Motor da conciliação COM DÚVIDAS (uso real a partir de dez/2026).
//
// Diferença para o engine.js (validado com nov/26): aqui o "valor transferido"
// de cada borderô NÃO é conhecido de antemão (o sistema não guarda). Ele sai do
// próprio extrato: o PIX/TED que paga o borderô É o transferido, e o que sobra
// (líquido + DED − transferido) vai para o Banco de Saldo.
//
// Quando o motor não tem certeza, ele NÃO chuta: levanta uma DÚVIDA. O Leo
// responde na tela (ou imprime o PDF), as respostas entram em `respostas` e o
// motor roda de novo. Respostas marcadas "lembrar" viram `regras` (tabela
// conc_regra) e não são perguntadas de novo nos meses seguintes.
//
// Tipos de dúvida:
//   F  favorecido desconhecido (não é cedente, nem despesa conhecida, nem regra)
//   B  qual borderô este pagamento quita? (mais de um possível, ou borderô de
//      outro cliente no mesmo dia que pode ser o pago a terceiro)
//   P  Prefeitura de Salvador: ISS ou IPTU?
//   S  saldo insuficiente: confirmar Retirada de Sócios
//
// Entradas:
//   lancamentos: saída do parser já filtrada ao período
//   borderos: [{num, data, cliente, liquido, ded}]  (período + 5 dias antes)
//   poolInicial: [{num, data, cliente, restante}] saldo disponível no início
//   clientes: nomes de cedentes (para reconhecer o favorecido)
//   regras: [{chave, tipo:'despesa'|'saldo'|'ignorar'|'cliente', descricao, clientes:[]}]
//   respostas: { [duvidaId]: {acao, descricao, bordero, cliente} }
//   mesRef 'YYYY-MM', periodoInicio 'YYYY-MM-DD'

const { classificaDespesa, tipoFicha, geraFicha, favLimpo } = require('./classificar');
const { norm, descBordero, descSaldo } = require('./engine');

const JANELA = 5;          // dias entre o borderô e o pagamento
const RATIO_OUTRO = 0.6;   // pagamento a terceiro: débito >= 60% do líquido+DED

function r2(n) { return Math.round(n * 100) / 100; }
function diasEntre(a, b) { return Math.round((Date.parse(a) - Date.parse(b)) / 86400000); }
function iso(dataBR) { if (!dataBR) return null; const p = dataBR.split('/'); return p[2] + '-' + p[1] + '-' + p[0]; }
function br(d) { const p = d.split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }

// chave de favorecido: sem "DES:", sem data no fim, normalizada
function chaveFav(fav) {
  return norm(favLimpo(String(fav || '').replace(/^DEST\.?\s*/i, '')));
}

function achaCedente(chave, clientes) {
  if (!chave || chave.length < 4) return null;
  let best = null;
  for (const c of clientes) {
    const nc = norm(c);
    if (!nc) continue;
    if (nc === chave || nc.startsWith(chave) || chave.startsWith(nc)) {
      if (!best || nc.length > norm(best).length) best = c;
    }
  }
  return best;
}

const PREFEITURA_SSA = /P\.?M\.?\s*SALVADOR|PREF.*SALVADOR/i;

function processa({ lancamentos, borderos, poolInicial, clientes, regras, respostas, mesRef, periodoInicio, seqInicial }) {
  respostas = respostas || {};
  const ini = periodoInicio || (mesRef + '-01');
  const regraPor = {};
  (regras || []).forEach(r => { regraPor[r.chave] = r; });
  const bords = (borderos || []).map(b => ({
    num: String(b.num), data: b.data, cliente: b.cliente || '', liquido: r2(+b.liquido || 0), ded: r2(+b.ded || 0),
    empresa: b.empresa, cap: r2(Math.max(0, +b.liquido || 0) + (+b.ded || 0)), transferido: r2(+b.transferido || 0), pago: !!b.pago || (+b.transferido || 0) > 0,
  }));
  const bordPorNum = {}; bords.forEach(b => { bordPorNum[b.num] = b; });
  // respostas "este favorecido também paga pelo cliente X" (lembrar) valem já nesta rodada
  const aliasRun = {};
  Object.values(respostas).forEach(r => { if (r && r.chave && r.lembrar && r.cliente) (aliasRun[r.chave] = aliasRun[r.chave] || []).push(r.cliente); });

  // pool FIFO (mais antigo -> mais novo)
  const pool = (poolInicial || []).map(p => ({ ...p, num: String(p.num), restante: r2(p.restante) }));
  const ordena = () => pool.sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : (+a.num - +b.num));
  ordena();
  const poolPor = {}; pool.forEach(p => { poolPor[p.num] = p; });
  const respX = (respostas.X && respostas.X.itens) || {};
  function addPool(b) {
    const rx = respX[b.num];
    if (rx && rx.acao === 'outra') { b.pago = true; b.outraConta = true; b.transferido = r2(+rx.valor || 0); }
    if (rx && rx.acao === 'saldo') b.semPagamentoOk = true;
    const cap = r2(b.cap - (b.outraConta ? b.transferido : 0));
    if (cap <= 0.004) return;
    const p = { num: b.num, data: b.data, cliente: b.cliente, restante: cap, novo: true };
    pool.push(p); poolPor[b.num] = p; ordena();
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
  function pagaBordero(b, valor) {
    b.pago = true; b.transferido = r2(b.transferido + valor);
    const p = poolPor[b.num];
    if (p) p.restante = r2(p.restante - valor);
  }

  const dias = [...new Set([
    ...bords.map(b => b.data),
    ...lancamentos.map(l => iso(l.data)),
  ].filter(Boolean))].sort();
  const porDiaLanc = {};
  lancamentos.forEach((l, i) => { const d = iso(l.data); if (!d) return; l._key = 'L' + i; (porDiaLanc[d] = porDiaLanc[d] || []).push(l); });
  const porDiaBord = {};
  bords.forEach(b => { (porDiaBord[b.data] = porDiaBord[b.data] || []).push(b); });

  const fichas = [], utilizacoes = [], socios = [];
  const duvidas = {}; // id -> dúvida (F agrupa vários lançamentos)
  let seq = +seqInicial || 0; // conciliações parciais no mês continuam a numeração
  const ano2 = mesRef.slice(2, 4), mes = mesRef.slice(5, 7);
  const numFicha = () => { seq++; return `${ano2}/${mes}/${String(seq).padStart(3, '0')}`; };

  const abertos = (dia) => bords.filter(b => !b.pago && b.cap > 0.004 && diasEntre(dia, b.data) >= 0 && diasEntre(dia, b.data) <= JANELA);
  const descCand = (b) => ({ num: b.num, data: b.data, cliente: b.cliente, liquido: b.liquido, ded: b.ded });

  function fichaSaldo(base, l, dia, extraDesc) {
    const { usados, falta } = consomeFIFO(l.debito);
    usados.forEach(u => utilizacoes.push({ data: dia, ficha: base.num, valorFicha: base.valor, bordero: u.num, valorUtil: u.valor }));
    const n = new Set(usados.map(u => u.num)).size;
    let descricao = usados.length ? descSaldo(usados) : 'SALDO UTILIZADO.';
    const f = { ...base, categoria: 'Saldo', labelFicha: 'BORDERÔ', descricao, origem: `saldo de ${n} borderôs` };
    if (falta > 0.004) {
      const id = 'S:' + l._key;
      const r = respostas[id];
      if (r && r.acao === 'socio') {
        socios.push({ data: dia, ficha: base.num, valor: falta, obs: (base.favExtrato || '') });
        f.descricao = (usados.length ? descricao.replace(/\.$/, '') + ' + ' : '') + 'RETIRADA DE SÓCIOS R$ ' + falta.toFixed(2).replace('.', ',') + '.';
        f.origem += ' + retirada de sócios';
      } else if (r && r.acao === 'despesa') {
        f.categoria = 'Despesa'; f.labelFicha = 'DESPESA';
        f.descricao = (r.descricao || 'DESPESA').toUpperCase();
        // devolve o que tinha consumido do saldo
        usados.forEach(u => { const p = poolPor[u.num]; if (p) p.restante = r2(p.restante + u.valor); });
        utilizacoes.splice(utilizacoes.length - usados.length, usados.length);
        f.origem = '';
      } else {
        duvidas[id] = { id, tipo: 'S', data: dia, valor: base.valor, banco: base.banco, favorecido: base.favExtrato, falta,
          pergunta: `O saldo dos borderôs acabou: faltaram R$ ${falta.toFixed(2)} para cobrir este pagamento. Lançar a diferença como Retirada de Sócios?`,
          opcoes: [{ acao: 'socio', rotulo: 'Sim, Retirada de Sócios' }, { acao: 'despesa', rotulo: 'Não, é Despesa (informar descrição)', pedeDescricao: true }] };
      }
    }
    if (extraDesc) f.descricao = extraDesc;
    fichas.push(f);
  }

  for (const dia of dias) {
    if (dia >= ini) (porDiaBord[dia] || []).forEach(addPool);
    for (const l of (porDiaLanc[dia] || [])) {
      if (!geraFicha(l)) continue;
      const chave = chaveFav(l.favorecido);
      const favExtrato = (l.favorecido || '').replace(/^DES:\s*/i, '').replace(/^DEST\.\s*/i, '');
      const tipo = tipoFicha(l);
      const regra = regraPor[chave];
      const respF = respostas['F:' + chave];
      const viaF = respF ? { tipo: respF.acao, descricao: respF.descricao, clientes: respF.cliente ? [respF.cliente] : [] } : null;
      const decisao = regra || viaF;
      if (decisao && decisao.tipo === 'ignorar') continue;
      const mkBase = () => ({ num: numFicha(), data: dia, valor: r2(l.debito), tipo, dcto: l.dcto, favExtrato, key: l._key, banco: l.banco || 'Bradesco' });

      // ---- Despesa ----
      let despDesc = decisao && decisao.tipo === 'despesa' ? decisao.descricao : (!decisao ? classificaDespesa(l.favorecido) : null);
      if (despDesc || (!decisao && PREFEITURA_SSA.test(l.favorecido))) {
        const base = mkBase();
        if (PREFEITURA_SSA.test(l.favorecido) && !(decisao && decisao.tipo === 'despesa')) {
          const id = 'P:' + l._key, r = respostas[id];
          if (r && r.acao) despDesc = r.acao === 'IPTU' ? 'PAGAMENTO DE IPTU - PREFEITURA DE SALVADOR.'
            : r.acao === 'ISS' ? 'PAGAMENTO DE ISS - PREFEITURA DE SALVADOR.' : (r.descricao || 'PAGAMENTO DE TRIBUTO MUNICIPAL - PREFEITURA DE SALVADOR.').toUpperCase();
          else duvidas[id] = { id, tipo: 'P', data: dia, valor: base.valor, banco: base.banco, favorecido: favExtrato,
            pergunta: 'Pagamento à Prefeitura de Salvador: é ISS ou IPTU?',
            opcoes: [{ acao: 'ISS', rotulo: 'ISS' }, { acao: 'IPTU', rotulo: 'IPTU' }, { acao: 'outro', rotulo: 'Outro (informar)', pedeDescricao: true }] };
        }
        fichas.push({ ...base, categoria: 'Despesa', labelFicha: 'DESPESA', descricao: (despDesc || 'PAGAMENTO DE TRIBUTO MUNICIPAL - PREFEITURA DE SALVADOR.').toUpperCase(), origem: '' });
        continue;
      }

      // ---- quem é o favorecido? ----
      let relacionados = [];
      const ced = achaCedente(chave, clientes || []);
      if (ced) relacionados.push(ced);
      if (decisao && decisao.tipo === 'cliente') relacionados.push(...(decisao.clientes || []));
      relacionados.push(...(aliasRun[chave] || []));
      relacionados = [...new Set(relacionados.filter(Boolean).map(c => norm(c)))];
      const conhecido = relacionados.length > 0 || (decisao && decisao.tipo === 'saldo');
      const base = mkBase();

      const cand = abertos(dia).filter(b => b.cap + 0.01 >= l.debito);
      const doCliente = cand.filter(b => relacionados.includes(norm(b.cliente)));
      const idB = 'B:' + l._key, rB = respostas[idB];

      // resposta explícita do Leo para ESTE pagamento
      if (rB && rB.acao === 'bordero' && bordPorNum[rB.bordero]) {
        const b = bordPorNum[rB.bordero];
        pagaBordero(b, l.debito);
        fichas.push({ ...base, categoria: 'Borderô', labelFicha: 'BORDERÔ', descricao: descBordero([b]), origem: b.num });
        continue;
      }
      if (rB && rB.acao === 'saldo') { fichaSaldo(base, l, dia); continue; }
      const soSaldo = !!(decisao && decisao.tipo === 'saldo');

      if (!conhecido) {
        // favorecido desconhecido: uma dúvida por favorecido (vale para todos os pagamentos a ele)
        const id = 'F:' + chave;
        const sug = cand.filter(b => diasEntre(dia, b.data) === 0 && l.debito >= RATIO_OUTRO * b.cap);
        const d = duvidas[id] || (duvidas[id] = { id, tipo: 'F', favorecido: favExtrato, chave, lancamentos: [],
          pergunta: `Quem é "${favLimpo(favExtrato)}"? Não é cedente nem despesa conhecida.`,
          opcoes: [
            { acao: 'cliente', rotulo: 'Paga por um cliente (escolher o cedente)', pedeCliente: true },
            { acao: 'saldo', rotulo: 'Pagamento por conta de cliente, sai do saldo' },
            { acao: 'despesa', rotulo: 'Despesa (informar descrição)', pedeDescricao: true },
            { acao: 'ignorar', rotulo: 'Não gera ficha' },
          ], sugestoes: [] });
        d.lancamentos.push({ data: dia, valor: base.valor, dcto: l.dcto, banco: base.banco });
        sug.forEach(b => { if (!d.sugestoes.some(s => s.num === b.num)) d.sugestoes.push(descCand(b)); });
        // provisório: sai do saldo até o Leo responder
        fichaSaldo(base, l, dia);
        continue;
      }

      // conhecido: tenta casar borderô do(s) cliente(s) relacionado(s)
      let escolhido = null;
      if (doCliente.length === 1) escolhido = doCliente[0];
      else if (doCliente.length > 1) {
        const mesmoDia = doCliente.filter(b => b.data === dia);
        if (mesmoDia.length === 1) escolhido = mesmoDia[0];
        else {
          duvidas[idB] = { id: idB, tipo: 'B', data: dia, valor: base.valor, banco: base.banco, favorecido: favExtrato, chave,
            pergunta: `Este pagamento de R$ ${base.valor.toFixed(2)} quita qual borderô?`,
            opcoes: [...doCliente.map(b => ({ acao: 'bordero', bordero: b.num, rotulo: `Borderô ${b.num} de ${br(b.data)} - ${b.cliente} (líquido ${b.cap.toFixed(2)})` })),
              { acao: 'saldo', rotulo: 'Nenhum, saiu do saldo' }] };
        }
      } else if (!soSaldo) {
        // nenhum borderô do próprio cliente: há borderô de OUTRO cliente no mesmo dia que pode ser pagamento a terceiro?
        const outros = cand.filter(b => b.data === dia && l.debito >= RATIO_OUTRO * b.cap);
        if (outros.length) {
          duvidas[idB] = { id: idB, tipo: 'B', data: dia, valor: base.valor, banco: base.banco, favorecido: favExtrato, chave,
            pergunta: `Pagamento de R$ ${base.valor.toFixed(2)} a "${favLimpo(favExtrato)}": é pagamento de borderô de outro cliente, ou saiu do saldo?`,
            opcoes: [...outros.map(b => ({ acao: 'bordero', bordero: b.num, rotulo: `Borderô ${b.num} de ${br(b.data)} - ${b.cliente} (líquido ${b.cap.toFixed(2)})`, lembraCliente: b.cliente })),
              { acao: 'saldo', rotulo: 'Nenhum, saiu do saldo' }] };
        }
      }
      if (escolhido) {
        pagaBordero(escolhido, l.debito);
        fichas.push({ ...base, categoria: 'Borderô', labelFicha: 'BORDERÔ', descricao: descBordero([escolhido]), origem: escolhido.num });
      } else fichaSaldo(base, l, dia);
    }
  }

  const pendX = bords.filter(b => b.data >= ini && !b.pago && b.cap > 0.004 && !respX[b.num]);
  // a confirmação dos borderôs sem pagamento é a ÚLTIMA pergunta (depende das outras)
  if (pendX.length && !Object.keys(duvidas).length) {
    duvidas.X = { id: 'X', tipo: 'X',
      pergunta: `${pendX.length} borderô(s) do período não têm pagamento neste extrato. Confirme: o líquido foi todo para o saldo, ou o borderô foi pago por outra conta?`,
      borderos: pendX.map(descCand) };
  }
  const saldoFinal = r2(pool.reduce((s, p) => s + Math.max(0, p.restante), 0));
  const periodo = bords.filter(b => b.data >= ini);
  return {
    fichas, utilizacoes, socios, saldoFinal, pool,
    duvidas: Object.values(duvidas),
    borderos: periodo.map(b => ({ ...b, gerado: r2(b.cap - b.transferido) })),
    semPagamento: periodo.filter(b => !b.pago && b.cap > 0.004).map(b => ({ num: b.num, cliente: b.cliente, liquido: b.cap })),
  };
}

module.exports = { processa, chaveFav, achaCedente };
