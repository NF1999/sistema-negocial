-- Últimos números calculados dos gráficos (INÍCIO / GRÁFICO), por empresa.
-- A tela mostra estes números na hora e recalcula em segundo plano.
create table if not exists dashboard_cache (
  chave text primary key,                 -- ex.: 'dash-1' (Negocial), 'dash-2' (NF), 'carteira-1'
  dados jsonb not null,
  atualizado_em timestamptz not null default now()
);
