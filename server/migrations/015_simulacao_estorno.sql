-- Simulador salvo + estorno de recompra/pendências ao excluir
alter table bordero add column if not exists simulacao boolean not null default false;
-- rastreio para estornar a recompra ao excluir o borderô/simulação
alter table titulo add column if not exists recompra_bordero_id bigint;
alter table titulo add column if not exists recompra_situacao_ant char(1);
-- rastreio para reabrir a pendência abatida ao excluir o borderô/simulação
alter table pendencia add column if not exists bordero_abatimento_id bigint;
create index if not exists idx_titulo_recompra_bordero on titulo(recompra_bordero_id);
create index if not exists idx_pendencia_abatimento on pendencia(bordero_abatimento_id);
