-- Recompra: cada baixa de recompra guarda o borderô que recomprou e os encargos do título
-- (juros de atualização e taxa), para o Alterar borderô poder refazer a recompra com precisão.
alter table baixa_titulo add column if not exists bordero_id bigint;
alter table baixa_titulo add column if not exists rec_juros numeric(15,2);
alter table baixa_titulo add column if not exists rec_tarifa numeric(15,2);
update baixa_titulo bt set bordero_id = t.recompra_bordero_id
  from titulo t
 where t.id = bt.titulo_id and bt.origem = 'recompra' and bt.estornado = false
   and bt.bordero_id is null and t.recompra_bordero_id is not null;
create index if not exists ix_baixa_titulo_bordero on baixa_titulo(bordero_id) where bordero_id is not null;
