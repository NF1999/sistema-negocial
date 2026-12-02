// Voz no app dos sócios: entende frases como
//   "duas duplicatas de 5 mil para 15/03 e 15/04"
//   "cheque de R$ 1.500 para 20 de janeiro"
//   "três duplicatas de 2.000 reais para 30, 60 e 90 dias"
// e devolve a lista de títulos { tipo, valor, vencimento (aaaa-mm-dd) }.
(function (root) {
  var MESES = { janeiro: 1, fevereiro: 2, 'março': 3, marco: 3, abril: 4, maio: 5, junho: 6, julho: 7,
    agosto: 8, setembro: 9, outubro: 10, novembro: 11, dezembro: 12 };
  var QTD = { um: 1, uma: 1, dois: 2, duas: 2, 'três': 3, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7,
    oito: 8, nove: 9, dez: 10, onze: 11, doze: 12 };
  var TIPOS = [['duplicata', 'duplicata'], ['cheque', 'cheque'], ['promiss', 'promiss'], ['nota', 'nota'], ['boleto', 'boleto'], ['contrato', 'contrato']];

  function iso(d) { return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
  function dataBase(b) { var p = String(b).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  // dia/mês sem ano: próxima ocorrência a partir da data base
  function proxima(dia, mes, ano, base) {
    if (ano) { if (ano < 100) ano += 2000; return new Date(ano, mes - 1, dia); }
    var d = new Date(base.getFullYear(), mes - 1, dia);
    if (d < base) d = new Date(base.getFullYear() + 1, mes - 1, dia);
    return d;
  }
  function numero(s) { // "5.000,50" | "5000" | "2,5"
    s = String(s);
    if (/,\d{1,2}$/.test(s)) return parseFloat(s.replace(/\./g, '').replace(',', '.'));
    if (/\.\d{3}(\.|$)/.test(s)) return parseFloat(s.replace(/\./g, ''));
    return parseFloat(s.replace(',', '.'));
  }

  function interpretaTrecho(t, base) {
    var datas = [], m;
    // 1) datas por extenso: "15 de março (de 2027)"
    t = t.replace(/(?:dia\s+)?(\d{1,2})\s+de\s+(janeiro|fevereiro|março|marco|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)(?:\s+de\s+(\d{2,4}))?/g,
      function (_, d, mes, a) { datas.push(proxima(+d, MESES[mes], a ? +a : 0, base)); return ' '; });
    // 2) datas numéricas: 15/03, 15/03/27, 15-03-2027
    t = t.replace(/(\d{1,2})[\/\-](\d{1,2})(?:[\/\-](\d{2,4}))?/g,
      function (_, d, mes, a) { datas.push(proxima(+d, +mes, a ? +a : 0, base)); return ' '; });
    // 3) prazos: "30, 60 e 90 dias" | "para 45 dias"
    t = t.replace(/((?:\d{1,3}\s*(?:,|e)\s*)*\d{1,3})\s*dias/g, function (_, lista) {
      lista.split(/\s*(?:,|e)\s*/).forEach(function (n) { if (n) { var d = new Date(base); d.setDate(d.getDate() + (+n)); datas.push(d); } });
      return ' ';
    });
    // 4) quantidade: "duas duplicatas", "3 cheques"
    var qtd = 0;
    m = t.match(/\b(\d{1,2}|um|uma|dois|duas|três|tres|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\s+(duplicatas?|cheques?|notas?|boletos?|t[ií]tulos?|promiss[oó]rias?|contratos?|parcelas?)/);
    if (m) { qtd = QTD[m[1]] || +m[1]; t = t.replace(m[0], ' ' + m[2] + ' '); }
    // 5) tipo
    var tipo = '';
    for (var i = 0; i < TIPOS.length; i++) if (t.indexOf(TIPOS[i][0]) >= 0) { tipo = TIPOS[i][1]; break; }
    // 6) valores falados por extenso antes de "mil": "cinco mil" -> "5 mil"; "mil reais" -> "1 mil"
    t = t.replace(/\b(um|uma|dois|duas|três|tres|quatro|cinco|seis|sete|oito|nove|dez|quinze|vinte|trinta|quarenta|cinquenta|cem)\s+mil/g,
      function (_, w) { return (({ quinze: 15, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, cem: 100 })[w] || QTD[w]) + ' mil'; });
    t = t.replace(/(^|[^\d\s])\s*\bmil\b/g, '$1 1 mil');
    // 7) valores: "5 mil", "R$ 5.000,00", "1500 reais", "2,5 mil"
    var valores = [];
    t.replace(/(?:r\$\s*)?(\d[\d.,]*)\s*(mil(?:h[õo]es)?)?/g, function (_, n, mil) {
      var v = numero(n.replace(/[.,]$/, ''));
      if (mil) v *= /h/.test(mil) ? 1e6 : 1e3;
      if (v > 0) valores.push(Math.round(v * 100) / 100);
      return ' ';
    });
    if (!valores.length) return [];
    var n = Math.max(qtd, datas.length, valores.length, 1);
    // faltou data: as próximas vêm de 30 em 30 dias depois da última
    while (datas.length && datas.length < n) { var d = new Date(datas[datas.length - 1]); d.setDate(d.getDate() + 30); datas.push(d); }
    var out = [];
    for (var k = 0; k < n; k++) {
      out.push({ tipo: tipo, valor: valores[Math.min(k, valores.length - 1)],
        vencimento: datas.length ? iso(datas[Math.min(k, datas.length - 1)]) : '' });
    }
    return out;
  }

  function interpretaFala(texto, dataBaseIso) {
    var base = dataBase(dataBaseIso);
    var t = ' ' + String(texto || '').toLowerCase().replace(/\s+/g, ' ') + ' ';
    // vários grupos: "... mais um cheque de ..." / ponto e vírgula
    var trechos = t.split(/\s(?:mais|e mais|e também|e tambem)\s|;|\.\s/);
    var out = [];
    trechos.forEach(function (tr) { out = out.concat(interpretaTrecho(tr, base)); });
    return out;
  }

  root.interpretaFala = interpretaFala;
  if (typeof module !== 'undefined') module.exports = { interpretaFala: interpretaFala };
})(typeof window !== 'undefined' ? window : globalThis);
