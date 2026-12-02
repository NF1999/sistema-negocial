-- Análise de crédito do Geraldo: cada análise feita fica guardada (histórico por cliente),
-- com os dados informados à mão (Serasa, faturamento, balanço) e o resultado das regras.
create table if not exists credito_analise (
  id              bigserial primary key,
  pessoa_id       bigint not null references pessoa(id),
  papel           text not null,              -- 'cedente' | 'sacado'
  empresa         text,                       -- '1' Negocial | '2' NF | null = ambas
  valor_operacao  numeric(15,2),
  entrada         jsonb not null default '{}'::jsonb,  -- dados digitados (Serasa, balanço...)
  resultado       jsonb not null default '{}'::jsonb,  -- indicadores, alertas, nota
  nota            integer,
  classe          text,
  limite_sugerido numeric(15,2),
  criado_por      text,
  criado_em       timestamptz not null default now()
);
create index if not exists ix_credito_analise_pessoa on credito_analise (pessoa_id, criado_em desc);

-- Pesquisa na internet com IA (paga por uso): guarda o parecer, as fontes e o custo.
create table if not exists credito_ia (
  id          bigserial primary key,
  pessoa_id   bigint not null references pessoa(id),
  analise_id  bigint references credito_analise(id) on delete set null,
  modelo      text,
  parecer     text,
  fontes      jsonb not null default '[]'::jsonb,
  tokens_in   integer,
  tokens_out  integer,
  buscas      integer,
  custo_usd   numeric(10,4),
  criado_por  text,
  criado_em   timestamptz not null default now()
);
create index if not exists ix_credito_ia_pessoa on credito_ia (pessoa_id, criado_em desc);
create index if not exists ix_credito_ia_mes on credito_ia (criado_em);
