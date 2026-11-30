-- Módulo básico de agentes e comissões (pronto para uso; sem dados ainda).
-- Um agente pode ser atribuído a um borderô; a comissão é perc_comissao x volume.
create table if not exists agente (
  id          serial primary key,
  nome        text not null,
  cpf_cnpj    varchar(18),
  perc_comissao numeric(6,3) default 0,
  ativo       boolean default true,
  obs         text,
  criado_em   timestamptz default now()
);

alter table bordero add column if not exists agente_id integer references agente(id);
create index if not exists idx_bordero_agente on bordero(agente_id);
