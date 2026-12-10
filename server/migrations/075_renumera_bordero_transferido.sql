-- Pedido do Leo (10/12/2026): o borderô 64962 da EMBALIMP foi transferido da NF para a Negocial
-- mantendo o nº da NF. Ele passa a ter o próximo nº da sequência da Negocial (esperado 39591).
-- Também corrige qualquer borderô da Negocial lançado depois dele que tenha herdado a sequência errada
-- (64963, 64964...), renumerando em ordem de lançamento. O nº antigo fica na observação.
do $$
declare
  alvo record;
  r record;
  prox integer;
begin
  select b.id, b.numero into alvo
    from bordero b join pessoa p on p.id = b.cedente_id
   where b.empresa_id = 1 and b.numero = 64962 and p.nome ilike '%EMBALIMP%'
   limit 1;
  if alvo.id is null then
    raise notice 'renumera: borderô 64962 EMBALIMP não encontrado na Negocial — nada feito';
    return;
  end if;
  select coalesce(max(numero), 0) + 1 into prox
    from bordero
   where empresa_id = 1 and numero < 64962;
  for r in
    select id, numero from bordero
     where empresa_id = 1 and coalesce(simulacao, false) = false
       and (id = alvo.id or (numero > 64962 and id > alvo.id))
     order by id
  loop
    update bordero
       set numero = prox,
           observacao = trim(coalesce(observacao, '') || ' [renumerado de ' || r.numero || ' para ' || prox ||
                             ' na sequência da Negocial em ' || to_char(now(), 'DD/MM/YYYY') || ']')
     where id = r.id;
    raise notice 'renumera: borderô id % passou de % para %', r.id, r.numero, prox;
    prox := prox + 1;
  end loop;
end $$;
