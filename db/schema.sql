-- ============================================================
-- Sistema Negocial — esquema do banco (PostgreSQL)
-- Modelo limpo do sistema novo. NÃO espelha os tipos Firebird
-- da Cuper; os dados da Cuper são convertidos na importação.
-- IDs preservam os códigos originais da Cuper para manter vínculos.
-- ============================================================

-- -------- Empresas (só Negocial e NF) --------
create table if not exists empresa (
  id            smallint primary key,            -- 1=Negocial, 2=NF (mesmos códigos da Cuper)
  razao_social  text not null,
  nome_fantasia text,
  cnpj          text,
  oficial       boolean not null default false,  -- Negocial=true (emite NF, conta oficial)
  criado_em     timestamptz not null default now()
);

-- -------- Tabelas de apoio (lookups) --------
create table if not exists banco (
  id             integer primary key,
  nome           text,
  cnab           text,
  conta_contabil text
);

create table if not exists agencia (
  id       integer primary key,
  banco_id integer references banco(id),
  numero   text,
  nome     text,
  digito   text
);

create table if not exists tipo_documento (
  id            integer primary key,
  descricao     text,
  taxa          numeric(9,4),
  emitir_boleto boolean,
  qtd_dias      integer
);

-- Situações do título (TIPO_DOCUMENTO_STATUS na Cuper)
create table if not exists situacao_titulo (
  id          integer primary key,
  descricao   text,
  perc_juros  numeric(9,4),
  perc_multa  numeric(9,4),
  taxa_banco  numeric(15,2)
);

create table if not exists portador (
  id        integer primary key,
  descricao text,
  tipo      text
);

create table if not exists classe (
  id        integer primary key,
  descricao text
);

create table if not exists atividade_profissional (
  id        integer primary key,
  descricao text
);

create table if not exists risco_score (
  id        integer primary key,
  descricao text,
  fator     numeric(9,4)
);

create table if not exists restricao (
  id        integer primary key,
  descricao text
);

-- -------- Pessoas (cadastro único: cedente e/ou sacado) --------
create table if not exists pessoa (
  id             bigint primary key,             -- = CSA_CODIGO_ID da Cuper
  tipo_cuper     char(1),                        -- C/S/A original (referência)
  eh_cedente     boolean not null default false,
  eh_sacado      boolean not null default false,
  nome           text not null,
  nome_fantasia  text,
  cpf_cnpj       text,
  pessoa_fisica  boolean,
  email          text,
  telefone       text,
  celular        text,
  status         text,
  atividade_id   integer references atividade_profissional(id),
  classe_id      integer references classe(id),
  restricao_id   integer references restricao(id),
  risco_score    integer references risco_score(id),
  -- limites e taxas padrão (usados em OPERAÇÕES)
  limite         numeric(15,2),
  limite_utilizado numeric(15,2),
  limite_sacado  numeric(15,2),
  taxa_fator     numeric(9,4),
  taxa_comissao  numeric(9,4),
  taxa_juros     numeric(9,4),
  taxa_desagio   numeric(9,4),
  taxa_prorroga  numeric(9,4),
  prazo_maximo   integer,
  prazo_minimo   integer,
  dt_contrato    date,
  dt_cadastro    date,
  obs            text,
  criado_em      timestamptz not null default now()
);
create index if not exists ix_pessoa_cpfcnpj on pessoa (cpf_cnpj);
create index if not exists ix_pessoa_nome on pessoa (lower(nome));

create table if not exists conta_bancaria (
  id                 bigint primary key,
  pessoa_id          bigint references pessoa(id),
  banco_id           integer references banco(id),
  agencia_id         integer references agencia(id),
  conta              text,
  compensacao        text,
  favorecido         text,
  cpfcnpj_favorecido text,
  tipo_favorecido    text
);
create index if not exists ix_conta_pessoa on conta_bancaria (pessoa_id);

create table if not exists fiador (
  cedente_id       bigint references pessoa(id),
  fiador_id        bigint references pessoa(id),
  tipo_fiador      text,
  tipo_responsavel text,
  qtd_cota         numeric(15,4),
  valor_cota       numeric(15,2)
);

create table if not exists limite (
  id                bigserial primary key,
  pessoa_id         bigint references pessoa(id),
  tipo_documento_id integer references tipo_documento(id),
  tipo              text,
  valor             numeric(15,2)
);

create table if not exists log_restricao (
  id           bigint primary key,
  restricao_id integer references restricao(id),
  pessoa_id    bigint references pessoa(id),
  tipo         text,
  obs          text,
  dt_cadastro  date
);

-- -------- Operações: borderôs e títulos --------
create table if not exists bordero (
  id              bigint primary key,            -- BOM_CODIGO_ID da Cuper
  empresa_id      smallint references empresa(id),
  cedente_id      bigint references pessoa(id),
  conta_cedente_id bigint references conta_bancaria(id),
  nota_fiscal     text,
  situacao        text,
  origem          text,
  valor_titulos   numeric(15,2),
  valor_liquido   numeric(15,2),
  valor_comissao  numeric(15,2),
  valor_iof       numeric(15,2),
  valor_iss       numeric(15,2),
  valor_pis       numeric(15,2),
  valor_cofins    numeric(15,2),
  valor_csll      numeric(15,2),
  valor_irenda    numeric(15,2),
  valor_despesa   numeric(15,2),
  perc_iof        numeric(9,4),
  perc_desagio    numeric(9,4),
  perc_comissao   numeric(9,4),
  dt_digitacao    date,
  dt_movimentacao date,
  dt_faturamento  date,
  pago            boolean,
  observacao      text,
  criado_em       timestamptz not null default now()
);
create index if not exists ix_bordero_empresa on bordero (empresa_id);
create index if not exists ix_bordero_cedente on bordero (cedente_id);
create index if not exists ix_bordero_dt on bordero (dt_movimentacao);

create table if not exists titulo (
  id               bigint primary key,           -- BOD_CODIGO_ID da Cuper
  bordero_id       bigint references bordero(id),
  sacado_id        bigint references pessoa(id),
  tipo_doc_id      integer references tipo_documento(id),
  portador_id      integer references portador(id),
  numero_doc       text,
  valor_titulo     numeric(15,2),
  valor_liquido    numeric(15,2),
  valor_final      numeric(15,2),
  valor_baixa      numeric(15,2),
  valor_f_compra   numeric(15,2),
  valor_comissao   numeric(15,2),
  valor_desagio    numeric(15,2),
  valor_juros      numeric(15,2),
  valor_multa      numeric(15,2),
  valor_iof        numeric(15,2),
  valor_despesa    numeric(15,2),
  saldo_devedor    numeric(15,2),
  perc_juros       numeric(9,4),
  perc_desagio     numeric(9,4),
  qtd_dias         integer,
  situacao_id      integer references situacao_titulo(id),
  dt_vencimento    date,
  dt_baixa         date,
  dt_digitacao     date,
  dt_prorrogacao   date,
  nosso_numero     text,
  remessa          text,
  banco_id         integer references banco(id),
  agencia_id       integer references agencia(id),
  endossante_id    bigint references pessoa(id),
  -- cheque (quando o título é cheque)
  ch_comp          text,
  ch_conta         text,
  ch_numero        text,
  -- controle de cobrança (tique): amarelo = enviado ao banco, verde = retorno confirmado
  cobranca_remessa boolean not null default false,
  cobranca_retorno boolean not null default false,
  -- marca quando o sacado era o "coringa" (888.888.888-88) e foi trocado pelo cedente na migração
  era_coringa      boolean not null default false,
  criado_em        timestamptz not null default now()
);
create index if not exists ix_titulo_bordero on titulo (bordero_id);
create index if not exists ix_titulo_sacado on titulo (sacado_id);
create index if not exists ix_titulo_situacao on titulo (situacao_id);
create index if not exists ix_titulo_venc on titulo (dt_vencimento);
create index if not exists ix_titulo_numero on titulo (sacado_id, numero_doc);
