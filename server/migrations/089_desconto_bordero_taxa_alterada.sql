-- Borderôs com a taxa reduzida no sistema: o recálculo tinha perdido o desconto (recompra e outros) que a Cuper já fazia
-- no líquido. Mantém a taxa nova e volta o desconto.
create temp table _bl (id bigint, hoje numeric, liquido numeric) on commit drop;
insert into _bl values
  (141594,655.46,53.94), (141598,2093.17,1883.25), (141599,2447.30,1801.65), (141602,13529.01,12529.01),
  (141603,5021.47,2996.27), (141604,1593.94,1373.10);
delete from _bl x where not exists (select 1 from bordero b where b.id=x.id and b.valor_liquido=x.hoje);

insert into correcao_liquido (tabela, id, antes)
select 'bordero', b.id, jsonb_build_object('valor_liquido',b.valor_liquido,'valor_f_compra',b.valor_f_compra,'valor_comissao',b.valor_comissao,
       'valor_iof',b.valor_iof,'valor_despesa',b.valor_despesa,'valor_pago',b.valor_pago)
  from bordero b join _bl x on x.id=b.id on conflict do nothing;

update bordero b set valor_liquido=x.liquido,
       valor_pago=case when b.forma_pagamento like 'Baixa automática%'
                       then greatest(round(x.liquido-coalesce(b.valor_recompra,0)-coalesce(b.valor_pendencias,0),2),0) else b.valor_pago end
  from _bl x where b.id=x.id;
drop table _bl;
