-- Pendência com vencimento, saldo (pagamento parcial) e juros de atraso no recebimento.
alter table pendencia add column if not exists dt_vencimento date;
alter table pendencia add column if not exists saldo numeric(15,2);          -- null = valor cheio em aberto
alter table pendencia add column if not exists valor_abatido numeric(15,2);  -- quanto foi abatido no borderô
update pendencia set dt_vencimento = dt_criacao::date where dt_vencimento is null;

-- cada recebimento (ou pagamento, se a factoring deve) feito pelo botão Resolver
create table if not exists pendencia_baixa (
  id            bigserial primary key,
  pendencia_id  bigint not null references pendencia(id),
  dt_pagamento  date not null,
  principal     numeric(15,2) not null default 0,   -- parte do saldo quitada
  juros         numeric(15,2) not null default 0,   -- juros de atraso cobrados
  taxa_juros    numeric(8,4),                       -- % ao mês usada
  dias          integer not null default 0,
  obs           text,
  estornado     boolean not null default false,
  criado_por    bigint,
  criado_em     timestamptz not null default now()
);
create index if not exists idx_pendencia_baixa_pend on pendencia_baixa(pendencia_id);
create index if not exists idx_pendencia_baixa_dt on pendencia_baixa(dt_pagamento);
