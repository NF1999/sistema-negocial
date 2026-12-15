-- Histórico do título na Consulta de títulos (pedido do Leo, 15/12/2026).
--
-- 1) Vencimento ORIGINAL: a prorrogação troca dt_vencimento e guarda em dt_prorrogacao só o
--    vencimento imediatamente anterior. Numa 2ª prorrogação o original se perdia. Agora a 1ª
--    prorrogação grava dt_venc_original e as seguintes não mexem mais nele.
--    Vazio = nunca foi prorrogado (o original é o próprio dt_vencimento).
alter table titulo add column if not exists dt_venc_original date;

-- Prorrogados no sistema novo: o motivo da pendência da prorrogação traz "venc. dd/mm/aaaa → ...";
-- a 1ª pendência de cada título tem o vencimento original.
update titulo t set dt_venc_original = x.orig
  from (
    select distinct on (p.titulo_id) p.titulo_id,
           to_date(substring(p.motivo from 'venc\. (\d{2}/\d{2}/\d{4})'), 'DD/MM/YYYY') as orig
      from pendencia p
     where p.titulo_id is not null and p.motivo like 'Prorrogação do título%'
       and substring(p.motivo from 'venc\. (\d{2}/\d{2}/\d{4})') is not null
     order by p.titulo_id, p.id
  ) x
 where x.titulo_id = t.id and t.dt_venc_original is null and x.orig is not null;

-- Demais prorrogados (vindos da Cuper ou sem pendência): o vencimento anterior guardado.
update titulo set dt_venc_original = least(dt_prorrogacao, dt_vencimento)
 where dt_venc_original is null and dt_prorrogacao is not null
   and dt_prorrogacao <> dt_vencimento;

-- 2) Histórico da situação de cobrança: antes só existia a situação ATUAL. Um título que foi para
--    a Serasa e voltou para "Em carteira" perdia o registro. Agora toda troca fica gravada
--    (trigger: vale para a troca na Consulta, em lote, na devolução de cheque e em qualquer outra tela).
create table if not exists titulo_cobranca_hist (
  id                    bigserial primary key,
  titulo_id             bigint not null references titulo(id) on delete cascade,
  situacao_cobranca_id  integer references situacao_cobranca(id),
  situacao_ant_id       integer,
  dt                    timestamptz not null default now(),
  origem                text not null default 'sistema'   -- 'sistema' | 'migração' (situação que já estava no título)
);
create index if not exists ix_titulo_cob_hist_titulo on titulo_cobranca_hist (titulo_id);

create or replace function fn_titulo_cobranca_hist() returns trigger as $$
begin
  if new.situacao_cobranca_id is distinct from old.situacao_cobranca_id and new.situacao_cobranca_id is not null then
    insert into titulo_cobranca_hist (titulo_id, situacao_cobranca_id, situacao_ant_id)
    values (new.id, new.situacao_cobranca_id, old.situacao_cobranca_id);
  end if;
  return new;
end;
$$ language plpgsql;

drop trigger if exists trg_titulo_cobranca_hist on titulo;
create trigger trg_titulo_cobranca_hist
  after update of situacao_cobranca_id on titulo
  for each row execute function fn_titulo_cobranca_hist();

-- Ponto de partida: a situação que cada título tem hoje (menos "Em carteira", que é o normal).
insert into titulo_cobranca_hist (titulo_id, situacao_cobranca_id, dt, origem)
select t.id, t.situacao_cobranca_id, now(), 'migração'
  from titulo t
  join situacao_cobranca sc on sc.id = t.situacao_cobranca_id
 where sc.nome <> 'Em carteira'
   and not exists (select 1 from titulo_cobranca_hist h where h.titulo_id = t.id);
