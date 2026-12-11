// Gera as planilhas da conciliação com exceljs:
//  - Banco de Saldo (.xlsx): abas Saldos, Utilizacoes, Socios (com fórmulas).
//  - Conferência (.xlsx): abas Conferência e "Borderôs sem pagamento".
const ExcelJS = require('exceljs');

function dBR(iso) { if (!iso) return ''; const p = String(iso).slice(0, 10).split('-'); return p[2] + '/' + p[1] + '/' + p[0]; }

async function gerarBancoSaldo({ borderos, utilizacoes, socios }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Saldos');
  ws.getCell('A1').value = 'BANCO DE SALDO - NEGOCIAL FACTORING';
  ws.getCell('A2').value = 'Colunas A a F são dados; G a J são calculados por fórmula. Não apague as fórmulas.';
  ws.getCell('H1').value = 'SALDO DISPONÍVEL:';
  ws.getCell('I1').value = { formula: 'SUM(I5:I5000)' };
  const head = ['Borderô', 'Data', 'Cliente', 'Valor líquido', 'DED', 'Valor transferido',
    'Saldo gerado', 'Saldo utilizado', 'Saldo restante', 'Status', 'Observação'];
  ws.getRow(4).values = head;
  ws.getRow(4).font = { bold: true };
  borderos.forEach((b, idx) => {
    const r = 5 + idx;
    ws.getCell(`A${r}`).value = b.num != null ? Number(b.num) || b.num : '';
    ws.getCell(`B${r}`).value = b.data ? new Date(b.data) : null;
    ws.getCell(`B${r}`).numFmt = 'dd/mm/yyyy';
    ws.getCell(`C${r}`).value = b.cliente || '';
    ws.getCell(`D${r}`).value = b.liquido != null ? b.liquido : null;
    ws.getCell(`E${r}`).value = b.ded || null;
    ws.getCell(`F${r}`).value = b.transferido || null;
    // G: literal quando override histórico; senão fórmula
    ws.getCell(`G${r}`).value = (b.saldoGeradoFixo != null)
      ? b.saldoGeradoFixo
      : { formula: `ROUND(MAX(0,D${r})+E${r}-F${r},2)` };
    ws.getCell(`H${r}`).value = { formula: `SUMIF(Utilizacoes!$D:$D,A${r},Utilizacoes!$E:$E)` };
    ws.getCell(`I${r}`).value = { formula: `ROUND(G${r}-H${r},2)` };
    ws.getCell(`J${r}`).value = { formula: `IF(I${r}<=0.004,"Quitado",IF(H${r}>0,"Parcial","Disponível"))` };
    ws.getCell(`K${r}`).value = b.obs || '';
    ['D', 'E', 'F', 'G', 'H', 'I'].forEach(c => ws.getCell(`${c}${r}`).numFmt = '#,##0.00');
  });
  ws.columns = [{ width: 10 }, { width: 12 }, { width: 34 }, { width: 14 }, { width: 10 },
    { width: 15 }, { width: 13 }, { width: 14 }, { width: 14 }, { width: 12 }, { width: 30 }];

  const wu = wb.addWorksheet('Utilizacoes');
  wu.getCell('A1').value = 'UTILIZAÇÕES DO SALDO (consumo FIFO)';
  wu.getRow(3).values = ['Data', 'Nº Ficha', 'Valor da ficha', 'Borderô', 'Valor utilizado'];
  wu.getRow(3).font = { bold: true };
  utilizacoes.forEach((u, idx) => {
    const r = 4 + idx;
    wu.getCell(`A${r}`).value = u.data ? new Date(u.data) : null; wu.getCell(`A${r}`).numFmt = 'dd/mm/yyyy';
    wu.getCell(`B${r}`).value = u.ficha;
    wu.getCell(`C${r}`).value = u.valorFicha != null ? u.valorFicha : null; wu.getCell(`C${r}`).numFmt = '#,##0.00';
    wu.getCell(`D${r}`).value = Number(u.bordero) || u.bordero;
    wu.getCell(`E${r}`).value = u.valorUtil != null ? u.valorUtil : null; wu.getCell(`E${r}`).numFmt = '#,##0.00';
  });
  wu.columns = [{ width: 12 }, { width: 12 }, { width: 14 }, { width: 10 }, { width: 14 }];

  const wsoc = wb.addWorksheet('Socios');
  wsoc.getCell('A1').value = 'RETIRADAS DE SÓCIOS';
  wsoc.getCell('D1').value = 'TOTAL GERAL:';
  wsoc.getCell('E1').value = { formula: 'SUM(C4:C5000)' };
  wsoc.getRow(3).values = ['Data', 'Nº Ficha', 'Valor', 'Acumulado no ano', 'Observação'];
  wsoc.getRow(3).font = { bold: true };
  (socios || []).forEach((s, idx) => {
    const r = 4 + idx;
    wsoc.getCell(`A${r}`).value = s.data ? new Date(s.data) : null; wsoc.getCell(`A${r}`).numFmt = 'dd/mm/yyyy';
    wsoc.getCell(`B${r}`).value = s.ficha;
    wsoc.getCell(`C${r}`).value = s.valor; wsoc.getCell(`C${r}`).numFmt = '#,##0.00';
    wsoc.getCell(`E${r}`).value = s.obs || '';
  });
  wsoc.columns = [{ width: 12 }, { width: 12 }, { width: 12 }, { width: 16 }, { width: 30 }];
  return wb.xlsx.writeBuffer();
}

async function gerarConferencia({ fichas, borderosSemPagamento }) {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Conferência');
  ws.getRow(1).values = ['Nº Ficha', 'Data', 'Valor', 'Categoria', 'Favorecido no extrato', 'Borderô(s) / origem', 'Banco'];
  ws.getRow(1).font = { bold: true };
  fichas.forEach((f, idx) => {
    const r = 2 + idx;
    ws.getCell(`A${r}`).value = f.num;
    ws.getCell(`B${r}`).value = dBR(f.data);
    ws.getCell(`C${r}`).value = f.valor; ws.getCell(`C${r}`).numFmt = '#,##0.00';
    ws.getCell(`D${r}`).value = f.categoria;
    ws.getCell(`E${r}`).value = f.favExtrato || '';
    ws.getCell(`F${r}`).value = f.origem || '';
    ws.getCell(`G${r}`).value = f.banco || 'Bradesco';
  });
  ws.columns = [{ width: 12 }, { width: 12 }, { width: 13 }, { width: 11 }, { width: 34 }, { width: 22 }, { width: 10 }];

  const wb2 = wb.addWorksheet('Borderôs sem pagamento');
  wb2.getRow(1).values = ['Borderô', 'Cliente', 'Líquido (foi todo para o saldo)'];
  wb2.getRow(1).font = { bold: true };
  (borderosSemPagamento || []).forEach((b, idx) => {
    const r = 2 + idx;
    wb2.getCell(`A${r}`).value = Number(b.num) || b.num;
    wb2.getCell(`B${r}`).value = b.cliente || '';
    wb2.getCell(`C${r}`).value = b.liquido; wb2.getCell(`C${r}`).numFmt = '#,##0.00';
  });
  wb2.columns = [{ width: 10 }, { width: 34 }, { width: 26 }];
  return wb.xlsx.writeBuffer();
}

module.exports = { gerarBancoSaldo, gerarConferencia };
