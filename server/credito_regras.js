'use strict';
// =====================================================================================
// Regras fixas da análise de crédito do Geraldo (sem IA, custo zero).
//
// Base: as 3 apostilas enviadas pelo Leo (02/12/2026):
//  - "Análise de Crédito para Factorings" (Machado/UFPR, 2009): 6 Cs do crédito,
//    pulverização (sacado ≤ 2% da carteira, cedente ≤ 10%, setor ≤ 20%),
//    não comprar mais de 1/3 do faturamento do cedente (até 50% em exceção),
//    ações cíveis/criminais = não aprovar, interpretação das consultas
//    (positivas x negativas x porte), índices: liquidez > 1, endividamento < 0,5,
//    lucratividade > 0, alçadas (individual / conjunta).
//  - "Análise de Crédito e Cobrança" (curso): bandeiras vermelhas, sinais de alerta de PJ,
//    faixas de score (< 500 alto risco, 500–700 médio, > 700 baixo), métodos de limite
//    (% do faturamento, % do PL, cliente novo começa conservador), composição do
//    endividamento (> 75% no curto prazo pressiona o caixa).
//  - "Factoring – aspectos básicos": a factoring só compra créditos "bem constituídos"
//    (lastro mercantil) — base para o alerta de sacado ligado ao cedente.
//
// Tudo aqui é função pura: recebe os dados já levantados e devolve nota, alertas e limite.
// Os parâmetros da política ficam em POLITICA para o Leo ajustar.
// =====================================================================================

const POLITICA = {
  conc_sacado: 0.02,          // sacado: no máximo 2% da carteira em aberto
  conc_cedente: 0.10,         // cedente: no máximo 10% da carteira em aberto
  fat_max_cedente: 1 / 3,     // comprar no máximo 1/3 do faturamento mensal do cedente
  pl_max_cedente: 0.20,       // limite de até 20% do PL do cedente
  tolerancia_dias: 3,         // atraso tolerado (compensação) para contar como "em dia"
  limite_inicial_sacado: 5000,
  limite_inicial_cedente: 20000,
  fator_classe: { A: 1, B: 0.75, C: 0.5, D: 0.25, E: 0 },
};

const MAX = { carater: 300, capacidade: 200, capital: 150, colateral: 100, condicoes: 150, conglomerado: 100 };

function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
function num(v) { if (v === null || v === undefined || v === '') return null; const n = Number(v); return isFinite(n) ? n : null; }
function brl(v) { return (Number(v) || 0).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function pct(v) { return (v * 100).toLocaleString('pt-BR', { minimumFractionDigits: 1, maximumFractionDigits: 1 }) + '%'; }
function dec(v) { return v.toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
function arred(v) { if (v >= 1000) return Math.floor(v / 500) * 500; return Math.floor(v / 100) * 100; }

function anosDesde(dataIso, hoje) {
  if (!dataIso) return null;
  const d = new Date(dataIso); if (isNaN(d)) return null;
  return (hoje - d) / (365.25 * 24 * 3600 * 1000);
}

/**
 * d = {
 *   papel: 'cedente'|'sacado', hoje?: Date,
 *   pessoa: { nome, pessoa_fisica, limite, limite_sacado, restricao, status, inativo, docs:{...}, fiadores },
 *   receita: { situacao, abertura, capital_social, cnae } | null,
 *   hist: { ... ver credito.js },
 *   carteira_total, exposicao, valor_operacao,
 *   manual: { serasa_score, restricoes_qtd, restricoes_valor, protestos_qtd, acoes_qtd,
 *             faturamento_mensal, ativo_circulante, passivo_circulante, estoques, disponivel,
 *             ativo_total, passivo_total, passivo_nao_circulante, pl, lucro_liquido, receita_liquida }
 * }
 */
function analisar(d) {
  const hoje = d.hoje || new Date();
  const papel = d.papel === 'cedente' ? 'cedente' : 'sacado';
  const p = d.pessoa || {};
  const h = d.hist || {};
  const m = d.manual || {};
  const rec = d.receita || null;
  const valorOp = num(d.valor_operacao) || 0;
  const alertas = []; const positivos = []; const indicadores = [];
  const cs = {};
  const add = (nivel, texto, c) => alertas.push({ nivel, texto, c });

  // ---------------- dados digitados (Serasa / balanço) ----------------
  const score = num(m.serasa_score);
  const restQ = num(m.restricoes_qtd); const restV = num(m.restricoes_valor);
  const protQ = num(m.protestos_qtd); const acoesQ = num(m.acoes_qtd);
  const fat = num(m.faturamento_mensal);
  const AC = num(m.ativo_circulante), PC = num(m.passivo_circulante), EST = num(m.estoques), DISP = num(m.disponivel);
  const AT = num(m.ativo_total), PNC = num(m.passivo_nao_circulante), PL = num(m.pl);
  let PT = num(m.passivo_total); if (PT === null && PC !== null && PNC !== null) PT = PC + PNC;
  const LL = num(m.lucro_liquido), RL = num(m.receita_liquida);

  const ind = {};
  if (AC !== null && PC) ind.lc = AC / PC;
  if (AC !== null && EST !== null && PC) ind.ls = (AC - EST) / PC;
  if (DISP !== null && PC) ind.li = DISP / PC;
  if (PT !== null && AT) ind.pct = PT / AT;
  if (PC !== null && PT) ind.ce = PC / PT;
  if (LL !== null && RL) ind.ml = LL / RL;
  if (LL !== null && PL) ind.roe = LL / PL;
  const temBalanco = Object.keys(ind).length > 0;

  // ---------------- 1. CARÁTER (intenção de pagar) ----------------
  let car;
  const pagos = h.pagos || 0;
  const pont = pagos ? (h.pagos_em_dia || 0) / pagos : null;
  if (pagos >= 3) {
    car = 60 + 240 * pont;
    indicadores.push({ nome: 'Pontualidade (pagos em dia)', valor: pct(pont), ref: '≥ 90%', ok: pont >= 0.9 });
    if (pont >= 0.9) positivos.push(`${pagos} títulos pagos, ${pct(pont)} em dia (até ${POLITICA.tolerancia_dias} dias de tolerância).`);
    else if (pont < 0.7) add('forte', `Só ${pct(pont)} dos ${pagos} títulos pagos foram em dia (atraso médio de ${Math.round(h.atraso_medio || 0)} dias).`, 'carater');
    else add('atencao', `Pontualidade de ${pct(pont)} nos ${pagos} títulos pagos (atraso médio de ${Math.round(h.atraso_medio || 0)} dias).`, 'carater');
  } else {
    car = 150; // sem histórico suficiente: neutro
    add('atencao', pagos ? `Pouco histórico conosco (${pagos} título(s) pago(s)). Cliente novo começa com limite conservador.` : 'Sem histórico de pagamentos conosco. Cliente novo começa com limite conservador.', 'carater');
  }
  if ((h.vencidos_valor || 0) > 0) {
    car -= 60;
    add('forte', `${h.vencidos_qtd} título(s) vencido(s) em aberto há mais de ${POLITICA.tolerancia_dias} dias: R$ ${brl(h.vencidos_valor)}.`, 'carater');
  }
  if ((h.ocorrencias_qtd || 0) > 0) {
    car -= 80;
    add('forte', `Histórico de ocorrências graves conosco (${h.ocorrencias_txt || h.ocorrencias_qtd}).`, 'carater');
  }
  if (papel === 'sacado' && (h.recomprados || 0) > 0 && h.titulos_total) {
    const pr = h.recomprados / h.titulos_total;
    if (pr > 0.1) { car -= 40; add('forte', `${h.recomprados} título(s) deste sacado tiveram de ser recomprados pelo cedente (${pct(pr)}).`, 'carater'); }
    else add('atencao', `${h.recomprados} título(s) deste sacado foram recomprados pelo cedente.`, 'carater');
  }
  if (p.restricao) { car -= 100; add('forte', `Cadastro com restrição interna: ${p.restricao}.`, 'carater'); }
  if (p.status === 'B') { car -= 60; add('forte', 'Cadastro marcado como Bloqueado.', 'carater'); }
  if (p.inativo) add('atencao', 'Cadastro está como Inativo.', 'carater');
  if (restQ !== null) {
    if (restQ > 0) {
      // apostila: pesar as negativas pelo porte da empresa
      let pen = Math.min(120, 30 * restQ);
      const rel = (restV !== null && fat) ? restV / fat : null;
      if (rel !== null && rel < 0.05) { pen = Math.round(pen / 2); add('atencao', `${restQ} restrição(ões) no Serasa (R$ ${brl(restV || 0)}), pequenas perto do faturamento (${pct(rel)}).`, 'carater'); }
      else add('forte', `${restQ} restrição(ões) no Serasa${restV ? ' somando R$ ' + brl(restV) : ''}.`, 'carater');
      car -= pen;
    } else positivos.push('Sem restrições no Serasa.');
  }
  if (protQ !== null && protQ > 0) { car -= Math.min(80, 25 * protQ); add('forte', `${protQ} protesto(s) em cartório.`, 'carater'); }
  if (acoesQ !== null && acoesQ > 0) {
    car -= Math.min(120, 60 * acoesQ);
    add('forte', `${acoesQ} ação(ões) judicial(is) informada(s). A apostila recomenda não aprovar quando há ações cíveis/criminais ligadas a fraude, sustação de protesto ou duplicata simulada.`, 'carater');
  }
  cs.carater = clamp(Math.round(car), 0, MAX.carater);

  // ---------------- 2. CAPACIDADE (gerar caixa para pagar / recomprar) ----------------
  let cap = 100;
  if (score !== null) {
    cap = 200 * clamp((score - 300) / 600, 0, 1);
    indicadores.push({ nome: 'Score Serasa', valor: String(Math.round(score)), ref: '> 700 baixo risco · 500–700 médio · < 500 alto', ok: score > 700 });
    if (score < 500) add('forte', `Score Serasa ${Math.round(score)}: faixa de alto risco (abaixo de 500).`, 'capacidade');
    else if (score <= 700) add('atencao', `Score Serasa ${Math.round(score)}: faixa de risco médio (500 a 700).`, 'capacidade');
    else positivos.push(`Score Serasa ${Math.round(score)}: faixa de baixo risco.`);
  }
  if (ind.lc !== undefined) {
    indicadores.push({ nome: 'Liquidez corrente (AC ÷ PC)', valor: dec(ind.lc), ref: '> 1,00', ok: ind.lc > 1 });
    if (ind.lc < 1) { cap -= 30; add('atencao', `Liquidez corrente ${dec(ind.lc)}: menos de R$ 1,00 de ativo de curto prazo para cada R$ 1,00 de dívida de curto prazo.`, 'capacidade'); }
  }
  if (ind.ls !== undefined) {
    indicadores.push({ nome: 'Liquidez seca ((AC − estoques) ÷ PC)', valor: dec(ind.ls), ref: '> 1,00', ok: ind.ls > 1 });
    if (ind.ls < 1) { cap -= 20; add('atencao', `Liquidez seca ${dec(ind.ls)} (abaixo de 1,00).`, 'capacidade'); }
    else if (ind.ls >= 1.2) cap += 10;
  }
  if (ind.li !== undefined) indicadores.push({ nome: 'Liquidez imediata (disponível ÷ PC)', valor: dec(ind.li), ref: 'quanto maior, melhor', ok: ind.li >= 0.2 });
  if (ind.ml !== undefined) {
    indicadores.push({ nome: 'Margem líquida (lucro ÷ receita)', valor: pct(ind.ml), ref: 'positiva', ok: ind.ml > 0 });
    if (ind.ml < 0) { cap -= 30; add('forte', `Prejuízo no período (margem líquida ${pct(ind.ml)}).`, 'capacidade'); }
    else cap += 10;
  }
  if (papel === 'sacado' && pagos >= 10 && pont !== null && pont >= 0.9) cap += 20;
  if (papel === 'cedente') {
    const volMes = h.vol_mensal_6m || 0;
    if (fat) {
      const comp = (volMes + valorOp) / fat;
      indicadores.push({ nome: 'Compra mensal ÷ faturamento do cedente', valor: pct(comp), ref: '≤ 33% (até 50% em exceção)', ok: comp <= POLITICA.fat_max_cedente });
      if (comp > 0.5) { cap -= 60; add('forte', `Estamos comprando ${pct(comp)} do faturamento mensal do cedente (política: até 1/3; exceção até 50%).`, 'capacidade'); }
      else if (comp > POLITICA.fat_max_cedente) { cap -= 30; add('atencao', `Compra mensal de ${pct(comp)} do faturamento (acima de 1/3: só como exceção).`, 'capacidade'); }
    }
    if (h.vol_ultimo_mes && volMes && h.vol_ultimo_mes > 2 * volMes) {
      cap -= 20;
      add('atencao', `Volume do último mês (R$ ${brl(h.vol_ultimo_mes)}) é mais que o dobro da média dos 6 meses (R$ ${brl(volMes)}). Verificar se é crescimento de vendas ou falta de caixa ("apagar incêndio").`, 'capacidade');
    }
  }
  cs.capacidade = clamp(Math.round(cap), 0, MAX.capacidade);

  // ---------------- 3. CAPITAL (solidez, tempo de empresa, endividamento) ----------------
  let capi;
  const idade = rec ? anosDesde(rec.abertura, hoje) : null;
  if (idade === null) capi = 60;
  else {
    capi = idade < 1 ? 20 : idade < 2 ? 50 : idade < 5 ? 80 : 100;
    if (idade < 1) add('forte', `Empresa aberta há menos de 1 ano (${Math.max(0, Math.round(idade * 12))} meses).`, 'capital');
    else if (idade < 2) add('atencao', `Empresa com menos de 2 anos de atividade.`, 'capital');
    else if (idade >= 5) positivos.push(`Empresa com ${Math.floor(idade)} anos de atividade.`);
  }
  if (PL !== null) {
    if (PL <= 0) { add('forte', `Patrimônio líquido negativo ou zerado (R$ ${brl(PL)}).`, 'capital'); }
    else capi += 30;
  } else if (rec && num(rec.capital_social) !== null) {
    capi += num(rec.capital_social) >= 100000 ? 20 : 10;
  } else capi += 20;
  if (ind.pct !== undefined) {
    indicadores.push({ nome: 'Endividamento geral (passivo ÷ ativo)', valor: dec(ind.pct), ref: '< 0,50', ok: ind.pct < 0.5 });
    if (ind.pct > 0.7) { capi -= 20; add('forte', `Endividamento alto: ${pct(ind.pct)} do ativo financiado por terceiros.`, 'capital'); }
    else if (ind.pct > 0.5) { capi -= 10; add('atencao', `Endividamento de ${pct(ind.pct)} do ativo (referência: abaixo de 50%).`, 'capital'); }
    else capi += 20;
  }
  if (ind.ce !== undefined) {
    indicadores.push({ nome: 'Composição do endividamento (curto prazo ÷ dívida total)', valor: pct(ind.ce), ref: '< 75%', ok: ind.ce < 0.75 });
    if (ind.ce > 0.75) add('atencao', `${pct(ind.ce)} das dívidas vencem no curto prazo: pressão no caixa.`, 'capital');
  }
  if (ind.roe !== undefined) indicadores.push({ nome: 'Rentabilidade do PL (lucro ÷ PL)', valor: pct(ind.roe), ref: 'positiva', ok: ind.roe > 0 });
  cs.capital = clamp(Math.round(capi), 0, MAX.capital);

  // ---------------- 4. COLATERAL (garantias) ----------------
  let col;
  if (papel === 'cedente') {
    col = 20;
    if ((p.fiadores || 0) > 0) { col += 40; positivos.push(`${p.fiadores} fiador(es)/avalista(s) cadastrado(s).`); }
    else add('atencao', 'Sem fiador/avalista cadastrado. A apostila recomenda o aval dos sócios em todo título negociado.', 'colateral');
    const docs = p.docs || {};
    const obrig = [['contrato_social', 'Contrato Social'], ['contrato_fomento', 'Contrato de Fomento'], ['id_socios', 'ID dos sócios'], ['cartao_cnpj', 'Cartão CNPJ']];
    const falta = obrig.filter(([k]) => !docs[k]).map(([, n]) => n);
    col += 10 * (obrig.length - falta.length);
    if (falta.length) add(falta.includes('Contrato de Fomento') ? 'forte' : 'atencao', `Documentos obrigatórios faltando: ${falta.join(', ')}.`, 'colateral');
    else positivos.push('Documentos obrigatórios completos.');
    if ((h.pendencias_valor || 0) > 0) { col -= 20; add('atencao', `Pendências abertas do cedente com a factoring: R$ ${brl(h.pendencias_valor)}.`, 'colateral'); }
  } else {
    col = 60; // no sacado, a garantia é o direito de regresso contra o cedente
    if (p.pessoa_fisica) { col -= 10; add('atencao', 'Sacado pessoa física: confirmar que o título nasce de venda mercantil real (a apostila veda cheque de PF sem lastro).', 'colateral'); }
  }
  cs.colateral = clamp(Math.round(col), 0, MAX.colateral);

  // ---------------- 5. CONDIÇÕES (política de pulverização e situação na Receita) ----------------
  let cond = 100;
  const lim = papel === 'cedente' ? POLITICA.conc_cedente : POLITICA.conc_sacado;
  const cart = num(d.carteira_total) || 0;
  const expo = num(d.exposicao) || 0;
  let share = null;
  if (cart > 0) {
    share = (expo + valorOp) / (cart + valorOp);
    indicadores.push({ nome: `Concentração na carteira (${papel})`, valor: pct(share), ref: `≤ ${pct(lim)}`, ok: share <= lim });
    if (share <= lim * 0.5) cond = 150;
    else if (share <= lim) cond = 110;
    else if (share <= lim * 2) { cond = 60; add('forte', `Concentração de ${pct(share)} da carteira neste ${papel}, acima da política (${pct(lim)}).`, 'condicoes'); }
    else { cond = 20; add('forte', `Concentração de ${pct(share)} da carteira neste ${papel}, muito acima da política (${pct(lim)}).`, 'condicoes'); }
  }
  let impeditivo = false;
  if (rec && rec.situacao) {
    const sit = String(rec.situacao).toUpperCase();
    if (sit !== 'ATIVA') { impeditivo = true; cond = 0; add('impeditivo', `Situação na Receita Federal: ${sit}. Não operar.`, 'condicoes'); }
    else positivos.push('CNPJ ativo na Receita Federal.');
  }
  cs.condicoes = clamp(Math.round(cond), 0, MAX.condicoes);

  // ---------------- 6. CONGLOMERADO (vínculos e grupo econômico) ----------------
  let cong;
  const vinc = h.vinculos || [];
  if (papel === 'cedente') {
    cong = (h.sacados_qtd || 0) ? 100 : 80;
    vinc.forEach((v) => { cong -= 30; add('forte', `Sacado ${v.nome} tem ${v.motivo} do cedente: risco de duplicata sem lastro (empresa do mesmo grupo ou laranja).`, 'conglomerado'); });
    if ((h.top_sacado_share || 0) > 0.3) {
      cong -= 20;
      add('atencao', `${pct(h.top_sacado_share)} da carteira em aberto deste cedente está em um só sacado (${h.top_sacado_nome}).`, 'conglomerado');
    }
  } else {
    const nced = h.cedentes_qtd || 0;
    cong = nced >= 3 ? 100 : nced === 2 ? 85 : 70;
    if (nced >= 3) positivos.push(`Já compramos títulos deste sacado de ${nced} cedentes diferentes.`);
    vinc.forEach((v) => { cong -= 30; add('forte', `Sacado tem ${v.motivo} do cedente ${v.nome}: risco de duplicata sem lastro.`, 'conglomerado'); });
  }
  cs.conglomerado = clamp(Math.round(cong), 0, MAX.conglomerado);

  // ---------------- nota, classe, decisão ----------------
  const nota = Object.keys(MAX).reduce((s, k) => s + cs[k], 0);
  let classe = nota >= 750 ? 'A' : nota >= 600 ? 'B' : nota >= 450 ? 'C' : nota >= 300 ? 'D' : 'E';
  if (impeditivo) classe = 'E';
  const DECISAO = {
    A: 'Pode operar normalmente.',
    B: 'Pode operar, com acompanhamento.',
    C: 'Operar com cautela: valores menores e garantia (aval/fiança). Decisão da Diretoria.',
    D: 'Não recomendado. Só com decisão conjunta dos dois sócios e garantia forte.',
    E: 'Não operar.',
  };

  // ---------------- limite sugerido ----------------
  const memoria = [];
  let base = null;
  const teto = cart > 0 ? cart * lim : null;
  if (papel === 'sacado') {
    const hist = Math.max((h.vol_mensal_12m || 0) * 1.5, h.maior_pago_em_dia || 0);
    if (pagos >= 3 && hist > 0) {
      base = hist;
      memoria.push(`Histórico: maior entre 1,5 × média mensal de 12 meses (R$ ${brl((h.vol_mensal_12m || 0) * 1.5)}) e o maior título pago em dia (R$ ${brl(h.maior_pago_em_dia || 0)}) = R$ ${brl(hist)}.`);
    } else {
      base = POLITICA.limite_inicial_sacado;
      memoria.push(`Sacado sem histórico suficiente: limite inicial de R$ ${brl(base)}.`);
    }
  } else {
    const caps = [];
    if (fat) caps.push([fat * POLITICA.fat_max_cedente, `1/3 do faturamento mensal (R$ ${brl(fat)})`]);
    if (PL && PL > 0) caps.push([PL * POLITICA.pl_max_cedente, `20% do patrimônio líquido (R$ ${brl(PL)})`]);
    if (caps.length) {
      caps.sort((a, b) => a[0] - b[0]);
      base = caps[0][0];
      memoria.push(`Base financeira: ${caps[0][1]} = R$ ${brl(base)}.`);
    } else if (h.vol_mensal_6m) {
      base = h.vol_mensal_6m * 1.2;
      memoria.push(`Base no histórico: 1,2 × média mensal operada nos últimos 6 meses (R$ ${brl(h.vol_mensal_6m)}) = R$ ${brl(base)}.`);
    } else {
      base = POLITICA.limite_inicial_cedente;
      memoria.push(`Cedente sem faturamento informado nem histórico: limite inicial de R$ ${brl(base)}.`);
    }
  }
  if (teto !== null && base > teto) { memoria.push(`Limitado pela política de concentração (${pct(lim)} da carteira) = R$ ${brl(teto)}.`); base = teto; }
  const fator = POLITICA.fator_classe[classe];
  let sugerido = arred(base * fator);
  memoria.push(`Classe ${classe}: × ${dec(fator)} = R$ ${brl(sugerido)}.`);
  const atual = papel === 'cedente' ? num(p.limite) : num(p.limite_sacado);

  if (valorOp > 0) {
    const disp = sugerido - expo;
    if (valorOp > Math.max(0, disp)) add('atencao', `Operação de R$ ${brl(valorOp)} passa do limite sugerido disponível (R$ ${brl(Math.max(0, disp))} = sugerido − já em aberto). Pela regra de alçada, decisão conjunta dos dois sócios.`, 'condicoes');
  }

  // ---------------- confiança (quanto dado tivemos) ----------------
  const fontes = [pagos >= 3, !!rec, score !== null || restQ !== null, temBalanco || !!fat].filter(Boolean).length;
  const confianca = fontes >= 3 ? 'alta' : fontes === 2 ? 'média' : 'baixa';
  if (confianca === 'baixa') add('atencao', 'Poucos dados para a análise. Informe a consulta Serasa e o faturamento para uma nota mais confiável.', null);

  const ordem = { impeditivo: 0, forte: 1, atencao: 2 };
  alertas.sort((a, b) => ordem[a.nivel] - ordem[b.nivel]);

  return {
    papel, nota, classe, decisao: DECISAO[classe], confianca,
    cs: Object.keys(MAX).map((k) => ({ c: k, pontos: cs[k], max: MAX[k] })),
    positivos, alertas, indicadores,
    concentracao: share,
    exposicao: expo,
    limite: { atual, sugerido, memoria },
  };
}

module.exports = { analisar, POLITICA, MAX };
