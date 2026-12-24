-- Continuação da 087: borderôs de 23/11 a 02/12/2026 e dois ajustes, pela cópia final da Cuper (02/12).
-- Só corrige onde o valor ainda é o conferido em 24/12; o de antes fica em correcao_liquido.
create temp table _bl (id bigint, hoje numeric, liquido numeric) on commit drop;
insert into _bl values
  (141085,-3478.46,-3474.75), (141387,3909.98,3913.69), (141545,4515.49,-3686.40), (141546,11704.33,7210.75),
  (141550,2095.07,1933.51), (141553,8486.93,7674.02), (141554,1344.87,530.24), (141555,7394.59,7125.44),
  (141561,794.09,37.99), (141564,8896.91,1104.31), (141565,3554.82,3524.71), (141566,6029.11,5560.67),
  (141571,16612.63,11313.61), (141582,19939.83,19861.00), (141585,30214.13,0.00), (141591,7473.55,0.01),
  (141601,2527.35,2510.10);
delete from _bl x where not exists (select 1 from bordero b where b.id=x.id and b.valor_liquido=x.hoje);

create temp table _tl (id bigint, hoje numeric, liquido numeric, fator numeric, adval numeric, iof numeric, despesa numeric, dias int) on commit drop;
insert into _tl values
  (540265,2322.55,2313.49,158.88,12.53,4.76,1.49,37), (540266,2192.94,2183.44,285.80,12.53,8.37,1.49,65), (540324,8896.91,8869.94,434.48,18.77,16.42,1.49,34), (540325,3554.82,3524.71,427.68,20.05,12.57,1.49,61),
  (540355,10080.11,10041.05,174.27,20.60,12.72,3.00,24), (540356,9859.72,9819.95,381.32,20.60,27.56,3.00,52), (540358,15586.12,15435.59,1002.28,167.81,30.11,5.20,35), (540359,14628.01,14564.41,1916.75,168.48,56.13,5.20,65),
  (540397,558.85,556.68,37.07,3.01,1.11,0.00,36), (540398,524.38,519.81,73.06,3.01,2.13,0.00,69), (540399,516.31,511.28,110.45,3.16,3.15,0.00,97), (540400,477.99,475.35,147.55,3.17,4.10,0.00,126),
  (540401,449.82,446.98,192.82,3.26,5.22,0.00,156), (539043,5133.07,5136.78,846.00,30.40,30.61,1.49,98), (539890,8843.32,8847.03,553.40,47.62,16.64,1.49,34);
delete from _tl x where not exists (select 1 from titulo t join _bl y on y.id=t.bordero_id where t.id=x.id and t.valor_liquido=x.hoje);

insert into correcao_liquido (tabela, id, antes)
select 'titulo', t.id, jsonb_build_object('valor_liquido',t.valor_liquido,'valor_f_compra',t.valor_f_compra,'valor_comissao',t.valor_comissao,
       'valor_iof',t.valor_iof,'valor_despesa',t.valor_despesa,'qtd_dias',t.qtd_dias)
  from titulo t join _tl x on x.id=t.id on conflict do nothing;
insert into correcao_liquido (tabela, id, antes)
select 'bordero', b.id, jsonb_build_object('valor_liquido',b.valor_liquido,'valor_f_compra',b.valor_f_compra,'valor_comissao',b.valor_comissao,
       'valor_iof',b.valor_iof,'valor_despesa',b.valor_despesa,'valor_pago',b.valor_pago)
  from bordero b join _bl x on x.id=b.id on conflict do nothing;

update titulo t set valor_liquido=x.liquido, valor_f_compra=x.fator, valor_comissao=x.adval, valor_iof=x.iof, valor_despesa=x.despesa, qtd_dias=x.dias
  from _tl x where x.id=t.id;
update bordero b set valor_f_compra=s.f, valor_comissao=s.c, valor_iof=s.i, valor_despesa=s.d
  from (select t.bordero_id, sum(t.valor_f_compra) f, sum(t.valor_comissao) c, sum(t.valor_iof) i, sum(t.valor_despesa) d
          from titulo t join _bl y on y.id=t.bordero_id where t.situacao<>'C' group by t.bordero_id) s
 where b.id=s.bordero_id;
update bordero b set valor_liquido=x.liquido,
       valor_pago=case when b.forma_pagamento like 'Baixa automática%'
                       then greatest(round(x.liquido-coalesce(b.valor_recompra,0)-coalesce(b.valor_pendencias,0),2),0) else b.valor_pago end
  from _bl x where b.id=x.id;
drop table _bl;
drop table _tl;
