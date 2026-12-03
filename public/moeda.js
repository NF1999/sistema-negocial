// ===== Formato de valores do sistema: 1.500,00 =====
// REGRA: todo valor em R$ aparece como 1.500,00 (milhar com ponto, vírgula decimal, sempre centavos),
// em telas, campos, tabelas, PDFs, relatórios, e-mails/cartas e no app. Banco/CNAB continuam só números.
// Este é o formatador ÚNICO — usado por index.html, app.html e portal.html.
//
// Campos digitáveis em R$: <input class="money">. A tela mostra 1.500,00, mas o .value lido
// pelo código continua numérico ("1500.00"), então os cálculos seguem iguais.

// 1500 -> "1.500,00" (não depende do idioma do navegador)
function fmtM(v) {
  var n = Number(v); if (!isFinite(n)) n = 0;
  var neg = n < 0; n = Math.round(Math.abs(n) * 100) / 100;
  var p = n.toFixed(2).split('.');
  return (neg && n ? '-' : '') + p[0].replace(/\B(?=(\d{3})+(?!\d))/g, '.') + ',' + p[1];
}
function fmtPct(v) { return fmtM(v) + '%'; }

// "1.500,00" / "1500,5" / "1.500" / "1500.00" / 1500 -> 1500 (null se vazio)
function moneyToNum(s) {
  if (s == null) return null; if (typeof s === 'number') return isNaN(s) ? null : s;
  s = String(s).trim(); if (s === '') return null;
  s = s.replace(/\s/g, '').replace(/R\$/gi, '');
  if (s.indexOf(',') >= 0) s = s.replace(/\./g, '').replace(',', '.');           // BR: ponto = milhar, vírgula = decimal
  else if (/^-?\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');          // "1.500" digitado = mil e quinhentos
  s = s.replace(/[^\d.-]/g, ''); var n = parseFloat(s); return isNaN(n) ? null : n; // "1500.00" (do banco) = decimal
}
function moneyFmt(v) { var n = moneyToNum(v); return n == null ? '' : fmtM(n); }

var _moneyDesc = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
function moneyArm(el) {
  if (!el || el._m) return; el._m = 1;
  if (el.type === 'number') el.type = 'text';
  el.setAttribute('inputmode', 'decimal'); el.removeAttribute('step'); el.removeAttribute('min');
  if (!el.placeholder) el.placeholder = '0,00';
  Object.defineProperty(el, 'value', {
    configurable: true,
    get: function () { var n = moneyToNum(_moneyDesc.get.call(el)); return n == null ? '' : n.toFixed(2); },
    set: function (v) { _moneyDesc.set.call(el, (v == null || v === '') ? '' : moneyFmt(v)); }
  });
  var raw = _moneyDesc.get.call(el); if (raw !== '') _moneyDesc.set.call(el, moneyFmt(raw));
  el.addEventListener('blur', function () { var r = _moneyDesc.get.call(el); if (r.trim() !== '') _moneyDesc.set.call(el, moneyFmt(r)); });
}
function moneyArmAll(root) { (root || document).querySelectorAll('input.money').forEach(moneyArm); }
(function () {
  function go() {
    moneyArmAll();
    new MutationObserver(function (ms) {
      ms.forEach(function (m) {
        m.addedNodes.forEach(function (n) {
          if (n.nodeType !== 1) return;
          if (n.matches && n.matches('input.money')) moneyArm(n); else if (n.querySelectorAll) moneyArmAll(n);
        });
      });
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go); else go();
})();
