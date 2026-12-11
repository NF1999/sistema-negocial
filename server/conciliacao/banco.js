'use strict';
// Banco de Saldo acumulado da conciliação: leitura da planilha do Leo (estado
// inicial), saldo disponível por borderô (pool FIFO) e junção do mês fechado.
//
// banco = { borderos: [{num, data, cliente, liquido, ded, transferido, gerado, fixo, obs}],
//           utilizacoes: [{data, ficha, valorFicha, bordero, valorUtil}],
//           socios: [{data, ficha, valor, obs}] }
const ExcelJS = require('exceljs');

const r2 = (n) => Math.round((+n || 0) * 100) / 100;
function valor(c) {
  if (c == null) return null;
  if (typeof c === 'object' && !(c instanceof Date)) {
    if ('result' in c) return c.result;
    if ('formula' in c || 'sharedFormula' in c) return undefined; // fórmula sem resultado gravado
    if (c.richText) return c.richText.map(t => t.text).join('');
  }
  return c;
}
function dataISO(v) {
  if (!v) return null;
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  const s = String(v).trim();
  let m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/); if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/); if (m) return m[0];
  return null;
}
const ehFormula = (c) => c && typeof c === 'object' && ('formula' in c || 'sharedFormula' in c);

async function lerBancoXlsx(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const ws = wb.getWorksheet('Saldos') || wb.worksheets[0];
  const wu = wb.getWorksheet('Utilizacoes') || wb.getWorksheet('Utilizações');
  const wsoc = wb.getWorksheet('Socios') || wb.getWorksheet('Sócios');
  if (!ws) throw new Error('Planilha sem a aba "Saldos"');
  const borderos = [];
  ws.eachRow((row, n) => {
    if (n < 5) return;
    const num = valor(row.getCell(1).value);
    if (num == null || num === '' || isNaN(+num)) return;
    const liquido = r2(valor(row.getCell(4).value));
    const ded = r2(valor(row.getCell(5).value));
    const transferido = r2(valor(row.getCell(6).value));
    const g = row.getCell(7).value;
    const fixo = !ehFormula(g) && g != null && g !== '';
    const gerado = fixo ? r2(valor(g)) : r2(Math.max(0, liquido) + ded - transferido);
    borderos.push({ num: String(num), data: dataISO(valor(row.getCell(2).value)), cliente: valor(row.getCell(3).value) || '',
      liquido, ded, transferido, gerado, fixo, obs: valor(row.getCell(11).value) || '' });
  });
  const utilizacoes = [];
  if (wu) wu.eachRow((row, n) => {
    if (n < 4) return;
    const b = valor(row.getCell(4).value), v = valor(row.getCell(5).value);
    if (b == null || v == null || isNaN(+v)) return;
    utilizacoes.push({ data: dataISO(valor(row.getCell(1).value)), ficha: String(valor(row.getCell(2).value) || ''),
      valorFicha: r2(valor(row.getCell(3).value)), bordero: String(b), valorUtil: r2(v) });
  });
  const socios = [];
  if (wsoc) wsoc.eachRow((row, n) => {
    if (n < 4) return;
    const v = valor(row.getCell(3).value);
    if (v == null || isNaN(+v) || !+v) return;
    socios.push({ data: dataISO(valor(row.getCell(1).value)), ficha: String(valor(row.getCell(2).value) || ''), valor: r2(v), obs: valor(row.getCell(5).value) || '' });
  });
  if (!borderos.length) throw new Error('Nenhum borderô encontrado na aba "Saldos" (a partir da linha 5)');
  return { borderos, utilizacoes, socios };
}

// saldo restante por borderô (mais antigo primeiro), só os que ainda têm saldo
function poolDe(banco) {
  const usado = {};
  (banco.utilizacoes || []).forEach(u => { usado[u.bordero] = r2((usado[u.bordero] || 0) + u.valorUtil); });
  return (banco.borderos || [])
    .map(b => ({ num: String(b.num), data: b.data, cliente: b.cliente, restante: r2(b.gerado - (usado[b.num] || 0)) }))
    .filter(p => p.restante > 0.004)
    .sort((a, b) => a.data < b.data ? -1 : a.data > b.data ? 1 : (+a.num - +b.num));
}
function disponivel(banco) { return r2(poolDe(banco).reduce((s, p) => s + p.restante, 0)); }
function ultimoMes(banco) {
  let m = '';
  (banco.borderos || []).forEach(b => { if (b.data && b.data.slice(0, 7) > m) m = b.data.slice(0, 7); });
  (banco.utilizacoes || []).forEach(u => { if (u.data && u.data.slice(0, 7) > m) m = u.data.slice(0, 7); });
  return m;
}

// junta o resultado do mês ao banco acumulado
function junta(banco, res) {
  const nums = new Set((banco.borderos || []).map(b => String(b.num)));
  const novos = res.borderos.filter(b => !nums.has(String(b.num))).map(b => ({
    num: b.num, data: b.data, cliente: b.cliente, liquido: b.liquido, ded: b.ded,
    transferido: b.transferido, gerado: r2(b.gerado), fixo: false,
    obs: b.outraConta ? 'Pago por outra conta' : (!b.pago ? 'Sem pagamento no extrato (todo para o saldo)' : ''),
  }));
  return {
    borderos: [...(banco.borderos || []), ...novos],
    utilizacoes: [...(banco.utilizacoes || []), ...res.utilizacoes],
    socios: [...(banco.socios || []), ...res.socios],
  };
}

module.exports = { lerBancoXlsx, poolDe, disponivel, junta, ultimoMes };
