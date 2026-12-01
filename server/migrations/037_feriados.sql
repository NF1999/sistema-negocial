-- Feriados para cálculo de prazos (vencimentos/boletos).
create table if not exists feriado (
  data      date primary key,
  descricao text,
  criado_em timestamptz not null default now()
);
