-- Conciliação bancária do Ubaldo (modelo NF 03) com etapa de DÚVIDAS.
-- Uma linha por mês. status: 'importada' (Banco de Saldo inicial vindo da planilha do Leo),
-- 'aberta' (extrato lido, dúvidas sendo respondidas), 'fechada' (3 arquivos gerados).
create table if not exists conciliacao (
  id           serial primary key,
  mes_ref      text not null,              -- 'YYYY-MM'
  de           date,
  ate          date,
  status       text not null default 'aberta',
  extrato_nome text,
  lancamentos  jsonb,                      -- extrato já lido (parser)
  respostas    jsonb not null default '{}'::jsonb,
  resultado    jsonb,                      -- fichas/utilizações do fechamento
  banco        jsonb,                      -- Banco de Saldo ACUMULADO após este mês
  arquivos     jsonb,                      -- links do Drive
  criado_por   text,
  criado_em    timestamptz not null default now(),
  fechado_por  text,
  fechado_em   timestamptz
);
create index if not exists ix_conciliacao_mes on conciliacao (mes_ref);

-- Respostas que o Leo mandou LEMBRAR: favorecido do extrato -> o que ele é.
-- tipo: despesa (descricao) | saldo | ignorar | cliente (clientes = cedentes por quem ele paga)
create table if not exists conc_regra (
  chave      text primary key,
  favorecido text,
  tipo       text not null,
  descricao  text,
  clientes   jsonb not null default '[]'::jsonb,
  criado_por text,
  criado_em  timestamptz not null default now()
);
