// Parser do extrato mensal do Bradesco (PDF) para a conciliação bancária do Ubaldo.
// Usa pdf-parse (mesmo motor já usado no projeto) — não depende de poppler/pdftotext.
//
// O extrato vem do pdf-parse como uma sequência de linhas. O padrão de cada
// lançamento é:
//   linha de data "DD/MM/YYYY" (só no 1º lançamento do dia)
//   linha(s) de histórico/tipo (ex.: "PAGTO ELETRON COBRANCA", "PIX ENVIADO")
//   linha de favorecido/detalhe (ex.: "HUPPERSYS TECNOLOGIA LTDA", "DES: ... 03/11")
//   linha de valores "<dcto><valor><saldo>" concatenada (ex.: "1735-516,8877.198,51")
// Alguns lançamentos (RENTAB.INVEST) vêm numa única linha tipo+dcto+valor+saldo.
//
// Desmembramos a linha de valores usando o ENCADEAMENTO DO SALDO: conhecendo o
// saldo anterior, o valor = |saldo_novo - saldo_anterior| e o sinal diz
// crédito/débito. Assim não dependemos de separador entre dcto, valor e saldo.

const pdf = require('pdf-parse');

function parseBR(s) {
  // "77.198,51" -> 77198.51 ; "-6.522,32" -> -6522.32
  if (s == null) return NaN;
  s = String(s).trim().replace(/\./g, '').replace(',', '.');
  return parseFloat(s);
}
function num2(v) { return (Math.round(v * 100) / 100); }

// Extrai o par (valor, saldo) e o dcto de uma linha de valores, sabendo o saldo anterior.
// Retorna { dcto, valor (com sinal), saldo } ou null se a linha não casar.
function desmembraValores(linha, saldoAnterior) {
  // Precisa de pelo menos dois grupos ",dd": um do valor, outro do saldo.
  const com  = [...linha.matchAll(/,\d{2}/g)];
  if (com.length < 2) return null;
  // saldo = último número com ",dd"; valor = número com ",dd" imediatamente antes.
  // O saldo começa logo após o fim do grupo ",dd" do valor (1º dos dois últimos).
  const fimValorComma = comm(com, linha);
  if (fimValorComma == null) return null;
  const saldoStr = linha.slice(fimValorComma);
  const antesSaldo = linha.slice(0, fimValorComma); // dcto + valor
  const saldo = parseBR(saldoStr);
  if (!isFinite(saldo)) return null;
  // valor pelo encadeamento
  const valor = num2(saldo - saldoAnterior);
  // dcto = antesSaldo sem o número do valor no fim
  const valorNum = antesSaldo.match(/-?[\d.]+,\d{2}$/);
  let dcto = antesSaldo;
  if (valorNum) dcto = antesSaldo.slice(0, antesSaldo.length - valorNum[0].length);
  dcto = dcto.replace(/\D/g, '');
  return { dcto, valor, saldo };
}

// Encontra o índice (dentro de 'linha') onde termina o grupo ",dd" do VALOR,
// ou seja, o começo do saldo. É o penúltimo grupo ",dd" da linha.
function comm(commas, linha) {
  if (commas.length < 2) return null;
  const penultimo = commas[commas.length - 2];
  return penultimo.index + 3; // ",dd" tem 3 chars
}

// Normaliza uma linha removendo espaços das pontas.
function limpa(l) { return (l || '').replace(/\s+/g, ' ').trim(); }

async function parseExtrato(buffer) {
  // Uint8Array puro: com Buffer o pdf-parse (pdf.js antigo) copia via `new Buffer()`,
  // que no Node novo cai no pool de memória e ele lê bytes errados ("bad XRef entry").
  const data = await pdf(new Uint8Array(buffer));
  let linhas = data.text.split('\n').map(x => x.replace(/\s+$/,''));

  // Corta o rodapé "Saldos Invest Fácil / Plus" (não faz parte do extrato de C/C).
  const corte = linhas.findIndex(l => /Saldos Invest/i.test(l));
  if (corte >= 0) linhas = linhas.slice(0, corte);

  linhas = linhas.map(limpa).filter(l => l !== '');

  const DATA_RE = /^(\d{2}\/\d{2}\/\d{4})$/;
  const VAL_RE  = /,\d{2}\d*$/; // linha que termina com número ,dd (valor/saldo)

  const lancamentos = [];
  let dataAtual = null, saldo = null, saldoVisto = false;
  let buffHist = []; // linhas de histórico/favorecido acumuladas antes da linha de valores

  for (let i = 0; i < linhas.length; i++) {
    const l = linhas[i];
    // data isolada
    const md = l.match(DATA_RE);
    if (md) { dataAtual = md[1]; buffHist = []; continue; }

    // SALDO ANTERIOR (linha + valor podem estar juntos ou separados)
    if (/SALDO ANTERIOR/i.test(l)) {
      const mv = l.match(/([\d.]+,\d{2})\s*$/);
      if (mv) { saldo = parseBR(mv[1]); }
      else {
        // valor na próxima linha
        const prox = linhas[i+1] || '';
        const mv2 = prox.match(/([\d.]+,\d{2})\s*$/);
        if (mv2) { saldo = parseBR(mv2[1]); i++; }
      }
      saldoVisto = true;
      buffHist = [];
      continue;
    }

    // Linha que termina em valor/saldo -> é linha de valores (fecha um lançamento).
    // Tem que ter PELO MENOS 2 grupos ",dd" (valor + saldo) na mesma linha.
    const grupos = (l.match(/,\d{2}/g) || []).length;
    const terminaValor = /,\d{2}$/.test(l) && grupos >= 2;
    // Caso "RENTAB.INVEST..." numa linha só: tipo+dcto+valor+saldo
    if (terminaValor) {
      // histórico desta transação: pode estar no buffer, e o início desta própria
      // linha pode conter o tipo (ex.: RENTAB.INVEST FACILCRED*776686...).
      let prefixoTipo = l.replace(/[\d.,-]+$/, '').trim(); // parte textual no início da linha de valores
      const dv = desmembraValores(l, saldo == null ? 0 : saldo);
      const tipoCand = (buffHist[0] || prefixoTipo || '').trim();
      // ignora linhas de resumo/cabeçalho (antes do SALDO ANTERIOR) e a linha "Total" do rodapé
      if (dv && saldo != null && saldoVisto && !/^total\b/i.test(tipoCand)) {
        const tipo = tipoCand;
        const favorecido = (buffHist.length > 1 ? buffHist.slice(1).join(' ') :
                            (buffHist.length === 1 && prefixoTipo ? prefixoTipo : '')).trim();
        lancamentos.push({
          data: dataAtual,
          tipo,
          favorecido,
          dcto: dv.dcto,
          valor: dv.valor,            // + crédito, - débito
          credito: dv.valor > 0 ? num2(dv.valor) : 0,
          debito:  dv.valor < 0 ? num2(-dv.valor) : 0,
          saldo: dv.saldo,
        });
        saldo = dv.saldo;
      }
      buffHist = [];
      continue;
    }

    // senão: linha de texto (tipo ou favorecido) -> acumula
    buffHist.push(l);
  }

  return {
    saldoFinal: saldo,
    lancamentos,
  };
}

module.exports = { parseExtrato, parseBR };
