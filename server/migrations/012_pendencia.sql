-- Pendências do cliente (cedente). Nos dois sentidos, qualquer motivo.
-- sentido: 'C' = cedente deve à factoring | 'F' = factoring deve ao cedente
create table if not exists pendencia (
  id          bigserial primary key,
  empresa_id  smallint not null,
  cedente_id  bigint not null,
  sacado_id   bigint,
  bordero_id  bigint,
  titulo_id   bigint,
  sentido     char(1) not null default 'C',
  motivo      text not null,
  valor       numeric(15,2) not null default 0,
  status      char(1) not null default 'A',   -- A = aberta | R = resolvida
  dt_criacao  timestamptz not null default now(),
  dt_resolucao timestamptz,
  obs_resolucao text,
  criado_por  bigint
);
create index if not exists idx_pendencia_cedente on pendencia(cedente_id);
create index if not exists idx_pendencia_status on pendencia(status);
create index if not exists idx_pendencia_empresa on pendencia(empresa_id);
