-- Log de processamento de arquivos de retorno CNAB 400 (Bradesco).
create table if not exists cnab_retorno (
  id serial primary key,
  banco_config_id integer,
  arquivo_nome text,
  qtd_registros integer not null default 0,
  qtd_liquidados integer not null default 0,
  qtd_baixados integer not null default 0,
  qtd_nao_encontrados integer not null default 0,
  valor_liquidado numeric(15,2) not null default 0,
  detalhe jsonb,
  criado_por text,
  criado_em timestamptz not null default now()
);
