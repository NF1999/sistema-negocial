// Boleto Bradesco para impressão (cópia da 2ª via do sistema interno, usada pelo Portal do Cedente).
(function(){
function bolMoeda(v){return fmtM(v);} // formatador único em /moeda.js
function bolData(s){if(!s)return '—';var p=String(s).slice(0,10).split('-');return p[2]+'/'+p[1]+'/'+p[0];}
function bolEsc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c];});}
// --- código de barras Interleaved 2 of 5 (44 dígitos) -> SVG ---
function i2of5svg(num){
  if(num.length%2)num='0'+num;
  var P={'0':'NNWWN','1':'WNNNW','2':'NWNNW','3':'WWNNN','4':'NNWNW','5':'WNWNN','6':'NWWNN','7':'NNNWW','8':'WNNWN','9':'NWNWN'};
  var els=[];els.push([1,1],[1,0],[1,1],[1,0]); // start NNNN
  for(var i=0;i<num.length;i+=2){var a=P[num[i]],b=P[num[i+1]];for(var j=0;j<5;j++){els.push([a[j]==='W'?3:1,1]);els.push([b[j]==='W'?3:1,0]);}}
  els.push([3,1],[1,0],[1,1]); // stop WNN
  var u=1.6,h=52,x=0,rects='';
  els.forEach(function(e){var w=e[0]*u;if(e[1])rects+='<rect x="'+x.toFixed(2)+'" y="0" width="'+w.toFixed(2)+'" height="'+h+'"/>';x+=w;});
  return '<svg width="'+x.toFixed(0)+'" height="'+h+'" viewBox="0 0 '+x.toFixed(0)+' '+h+'" xmlns="http://www.w3.org/2000/svg" fill="#000">'+rects+'</svg>';
}
function boletoAbrir(boletos,conta,w){
  w=w||window.open('','_blank');if(!w){alert('Libere pop-ups para ver o boleto');return;}
  function m(v){return bolMoeda(v);} function d(s){return bolData(s);}
  var bancoLinha='237-2';
  var ag=conta.agencia+(conta.agencia_dv?'-'+conta.agencia_dv:'');
  var agCod=ag+' / '+(conta.cedente||'');
  var benef=conta.beneficiario.nome+'   CNPJ: '+conta.beneficiario.cnpj;
  var instr=(conta.mensagens||[]).map(function(x){return bolEsc(x);}).join('<br>');
  function sacadorTxt(b){var s=b.sacador||{};var n=(typeof s==='string')?s:(s.nome||'');var dc=(typeof s==='object'&&s.doc)?s.doc:'';return bolEsc(n)+(dc?'   CNPJ: '+bolEsc(dc):'');}
  var fichas=boletos.map(function(b){
    var barras=i2of5svg(b.codigo_barras||'');
    var sac=sacadorTxt(b);
    // 2ª via atualizada (boleto vencido): encargos nos campos de mora e valor cobrado
    var at=!!b.atualizado;
    var instrB=instr+(at?'<br><br><b>2ª VIA ATUALIZADA ATÉ '+d(b.vencimento)+'.</b><br>VENCIMENTO ORIGINAL '+d(b.vencimento_original)+' · VALOR ORIGINAL R$ '+m(b.valor)+'<br>JUROS DE '+String(b.juros_mes).replace('.',',')+'% AO MÊS: '+b.dias_atraso+' DIA(S) × R$ '+m(b.mora_dia)+' = R$ '+m(b.mora)+(b.multa>0?'<br>MULTA: R$ '+m(b.multa):''):'');
    var moraTxt=at?'<b>R$ '+m((b.mora||0)+(b.multa||0))+'</b>':'&nbsp;';
    var cobradoTxt=at?'<b class="big">R$ '+m(b.valor_cobrado)+'</b>':'&nbsp;';
    // Canhoto: Recibo do Sacado (linha de recorte abaixo)
    var recibo='<div class="bol recibo">'+
      '<div class="lead"><div class="bk">BRADESCO <b>'+bancoLinha+'</b></div><div class="ld" style="font-size:12px">Recibo do Sacado</div></div>'+
      '<table class="bt">'+
      '<tr><td class="l" style="width:72%">Beneficiário (Cedente)<br><b>'+bolEsc(benef)+'</b></td><td class="l">Vencimento<br><b class="big">'+d(b.vencimento)+'</b></td></tr>'+
      '<tr><td class="l">Nº documento<br><b>'+bolEsc(b.numero_doc||'')+'</b> &nbsp; · &nbsp; Nosso número<br><b>'+bolEsc(b.nosso_numero||'')+'</b></td><td class="l">'+(at?'(=) Valor cobrado (atualizado)<br><b class="big">R$ '+m(b.valor_cobrado)+'</b>':'(=) Valor do documento<br><b class="big">R$ '+m(b.valor)+'</b>')+'</td></tr>'+
      '<tr><td class="l">Sacado<br><b>'+bolEsc(b.pagador.nome||'')+'</b>'+(b.pagador.doc?'   CPF/CNPJ: '+bolEsc(b.pagador.doc):'')+'</td><td class="l">Sacador / Avalista<br><b>'+sac+'</b></td></tr>'+
      '</table></div>'+
      '<div class="cut"><span>✂ recorte aqui</span></div>';
    var ficha='<div class="bol">'+
      '<div class="lead"><div class="bk">BRADESCO <b>'+bancoLinha+'</b></div><div class="ld">'+bolEsc(b.linha_digitavel||'')+'</div></div>'+
      '<table class="bt">'+
      '<tr><td class="l" style="width:72%">Local de pagamento<br><b>'+bolEsc(conta.local_pagamento||'Pagável em qualquer banco')+'</b></td><td class="l">Vencimento<br><b class="big">'+d(b.vencimento)+'</b></td></tr>'+
      '<tr><td class="l">Beneficiário (Cedente)<br><b>'+bolEsc(benef)+'</b></td><td class="l">Agência / Código beneficiário<br><b>'+bolEsc(agCod)+'</b></td></tr>'+
      '<tr>'+
        '<td class="l"><table class="sub"><tr>'+
          '<td>Data documento<br><b>'+d(new Date().toISOString())+'</b></td>'+
          '<td>Nº documento<br><b>'+bolEsc(b.numero_doc||'')+'</b></td>'+
          '<td>Espécie<br><b>'+bolEsc(b.especie||'DM')+'</b></td>'+
          '<td>Aceite<br><b>N</b></td>'+
          '<td>Data process.<br><b>'+d(new Date().toISOString())+'</b></td>'+
        '</tr></table></td>'+
        '<td class="l">Nosso número<br><b>'+bolEsc(b.nosso_numero||'')+'</b></td>'+
      '</tr>'+
      '<tr>'+
        '<td class="l"><table class="sub"><tr>'+
          '<td>Uso do banco</td><td>Carteira<br><b>'+bolEsc(conta.carteira||'')+'</b></td><td>Espécie<br><b>R$</b></td><td>Quantidade</td><td>Valor</td>'+
        '</tr></table></td>'+
        '<td class="l">(=) Valor do documento<br><b class="big">R$ '+m(b.valor)+'</b></td>'+
      '</tr>'+
      '<tr><td class="l" rowspan="5" style="vertical-align:top">Instruções (texto de responsabilidade do beneficiário)<br><br>'+instrB+'</td><td class="l">(-) Desconto / abatimento<br>&nbsp;</td></tr>'+
      '<tr><td class="l">(-) Outras deduções<br>&nbsp;</td></tr>'+
      '<tr><td class="l">(+) Mora / multa<br>'+moraTxt+'</td></tr>'+
      '<tr><td class="l">(+) Outros acréscimos<br>&nbsp;</td></tr>'+
      '<tr><td class="l">(=) Valor cobrado<br>'+cobradoTxt+'</td></tr>'+
      '<tr><td class="l" colspan="2">Sacado (Pagador)<br><b>'+bolEsc(b.pagador.nome||'')+'</b>'+(b.pagador.doc?'   CPF/CNPJ: '+bolEsc(b.pagador.doc):'')+'<br>'+bolEsc(b.pagador.endereco||'')+'</td></tr>'+
      '<tr><td class="l" colspan="2">Sacador / Avalista<br><b>'+sac+'</b></td></tr>'+
      '</table>'+
      '<div class="barras">'+barras+'</div>'+
    '</div>';
    return '<div class="grp">'+recibo+ficha+'</div>';
  }).join('');
  var html='<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Boleto'+(boletos.length>1?'s ('+boletos.length+')':'')+'</title><style>'+
    '@page{size:A4;margin:0}*{box-sizing:border-box;-webkit-print-color-adjust:exact;print-color-adjust:exact;color-adjust:exact}'+
    'body{font-family:Arial,Helvetica,sans-serif;color:#000;margin:0;background:#fff;padding:12mm}'+
    '.bol{border:1px solid #000;margin:0 auto 10mm;max-width:186mm;page-break-inside:avoid}'+
    '.lead{display:flex;align-items:center;border-bottom:2px solid #000;padding:6px 10px;gap:14px}'+
    '.lead .bk{font-size:20px;font-weight:800;color:#cc092f;white-space:nowrap}.lead .bk b{color:#000}'+
    '.lead .ld{flex:1;text-align:right;font-size:15px;font-weight:700;letter-spacing:.3px}'+
    'table.bt{width:100%;border-collapse:collapse}'+
    '.bt td.l{border:1px solid #000;padding:3px 7px;font-size:10px;color:#333;vertical-align:top;line-height:1.35}'+
    '.bt td.l b{color:#000;font-size:12px}.bt td.l b.big{font-size:14px}'+
    'table.sub{width:100%;border-collapse:collapse}table.sub td{border-left:1px solid #000;padding:0 6px;font-size:10px;color:#333}table.sub tr td:first-child{border-left:0;padding-left:0}'+
    '.barras{padding:10px 10px 4px}'+
    '.grp{page-break-inside:avoid;margin:0 auto 10mm;max-width:186mm}'+
    '.grp .bol{margin:0 auto}'+
    '.recibo{border-bottom:1px solid #000}'+
    '.cut{border-top:1px dashed #666;text-align:right;font-size:9px;color:#777;margin:0 auto 4px;max-width:186mm;line-height:1}'+
    '.cut span{background:#fff;padding:0 6px;position:relative;top:-6px}'+
    '.btn{display:block;width:280px;margin:14px auto 20px;padding:12px;background:#0f0f0f;color:#F5C518;border:0;border-radius:8px;font-size:15px;font-weight:700;cursor:pointer}'+
    '@media print{.btn{display:none}}</style></head><body>'+
    fichas+
    '<button class="btn" onclick="window.print()">Imprimir / Salvar PDF</button>'+
    '</body></html>';
  w.document.open();w.document.write(html);w.document.close();
}

window.boletoAbrir=boletoAbrir;
})();
