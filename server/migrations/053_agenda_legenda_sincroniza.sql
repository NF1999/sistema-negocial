-- Agenda: os lançamentos passam a seguir a legenda atual da conta recorrente.
-- (Leo trocou a legenda "Joel (pessoal)" para "JSL" nas contas, mas os lançamentos
--  já gravados continuavam apontando para a tag antiga.)

-- 1) Garante uma tag para cada legenda usada nas contas.
insert into agenda_tag (nome, cor, escopo)
select distinct on (c.tag_nome) c.tag_nome, coalesce(c.tag_cor, '#F5C518'), 'E'
  from conta_recorrente c
 where c.tag_nome is not null
   and not exists (select 1 from agenda_tag t where t.nome = c.tag_nome)
 order by c.tag_nome, c.id;
update agenda_tag set ativo = true where nome in (select tag_nome from conta_recorrente where tag_nome is not null);

-- 2) Lançamentos gerados por uma conta passam a usar a tag da legenda atual dela.
update agenda_item i
   set tag_id = t.id
  from conta_recorrente c,
       lateral (select id from agenda_tag where nome = c.tag_nome order by ativo desc, id limit 1) t
 where i.conta_id = c.id
   and i.tag_id is distinct from t.id;

-- 3) Joel → JSL: se nenhuma conta usa mais "Joel (pessoal)" e já existe a legenda "JSL",
--    os lançamentos avulsos que sobraram com Joel vão para JSL e a tag antiga sai da lista.
update agenda_item
   set tag_id = (select id from agenda_tag where upper(nome) = 'JSL' order by ativo desc, id limit 1)
 where tag_id in (select id from agenda_tag where nome = 'Joel (pessoal)')
   and exists (select 1 from agenda_tag where upper(nome) = 'JSL')
   and not exists (select 1 from conta_recorrente where tag_nome = 'Joel (pessoal)');
update agenda_tag set ativo = false
 where nome = 'Joel (pessoal)'
   and exists (select 1 from agenda_tag where upper(nome) = 'JSL')
   and not exists (select 1 from conta_recorrente where tag_nome = 'Joel (pessoal)');
