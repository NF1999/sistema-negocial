-- Suporte a geração de remessa CNAB 400 (Bradesco).
alter table banco_config add column if not exists codigo_empresa varchar(20);
alter table banco_config add column if not exists nome_empresa text;

-- Preenche o código da empresa (fornecido pelo banco) com o convênio e o nome oficial.
update banco_config set codigo_empresa = coalesce(codigo_empresa, convenio),
                        nome_empresa   = coalesce(nome_empresa, 'NEGOCIAL FACTORING LTDA')
 where banco = '237';

-- Log de arquivos de remessa gerados (para histórico e reprocessamento).
create table if not exists cnab_remessa (
  id serial primary key,
  banco_config_id integer not null,
  sequencia integer not null,        -- nº sequencial do arquivo (remessa_seq)
  arquivo_nome text,
  qtd_titulos integer not null default 0,
  valor_total numeric(15,2) not null default 0,
  titulo_ids bigint[] not null default '{}',
  criado_por text,
  criado_em timestamptz not null default now()
);
create index if not exists idx_cnab_remessa_cfg on cnab_remessa(banco_config_id);
