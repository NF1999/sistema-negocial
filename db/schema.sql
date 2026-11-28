-- ============================================================
-- Sistema Negocial — esquema do banco (PostgreSQL)
-- Modelo limpo do sistema novo. NÃO espelha os tipos Firebird
-- da Cuper; os dados da Cuper são convertidos na importação.
-- IDs preservam os códigos originais da Cuper para manter vínculos.
--
-- Chaves da Cuper confirmadas (tipos_cuper.txt):
--   BORDERO_MESTRE PK = BOM_SEQUENCIA_ID  (BOM_CODIGO_ID é o nº do borderô
--      por empresa e se repete entre empresas). BOD liga por BOM_SEQUENCIA_ID.
--   BANCO/AGENCIA/PORTADORES usam códigos TEXTO (ex.: "001", "341", "0001").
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
  id             varchar(4) primary key,          -- BAN_CODIGO_ID (ex.: "001", "341")
  nome           text,
  cnab           text,
  conta_contabil text
);

create table if not exists agencia (
  id       varchar(6) primary key,                -- AGC_CODIGO_ID (texto)
  banco_id varchar(4) references banco(id),
  numero   text,
  nome     text,
  digito   text
);

create table if not exists portador (
  id        varchar(4) primary key,               -- PRT_CODIGO_ID (texto)
  descricao text,
  tipo      text
);

create table if not exists tipo_documento (
  id            integer primary key,               -- TDC_CODIGO_ID
  descricao     text,
  taxa          numeric(15,4),
  emitir_boleto boolean,
  qtd_dias      integer
);

-- Motivos de devolução de cheque (TIPO_DOCUMENTO_STATUS na Cuper — 32 motivos
-- de devolução, ex.: "CH DEVOLVIDO - Insuficiencia de fundos"). NÃO é a situação
-- do título; a situação real do título está em titulo.situacao (B/N/C/P).
create table if not exists motivo_devolucao (
  id          integer primary key,                 -- TDS_CODIGO_ID
  descricao   text,
  perc_juros  numeric(15,4),
  perc_multa  numeric(15,4),
  taxa_banco  numeric(15,2)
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
  fator     numeric(15,4)
);

create table if not exists restricao (
  id        integer primary key,
  descricao text
);

-- -------- Pessoas (cadastro único: cedente e/ou sacado) --------
-- Tipos refinados quando chegar a parte 2 (CEDENTE_SACADO, 93 colunas).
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
  risco_score    numeric(15,4),                  -- CSA_RISCO_SCORE (score calculado, double)
  limite         numeric(15,2),
  limite_utilizado numeric(15,2),
  limite_sacado  numeric(15,2),
  taxa_fator     numeric(15,4),
  taxa_comissao  numeric(15,4),
  taxa_juros     numeric(15,4),
  taxa_desagio   numeric(15,4),
  taxa_prorroga  numeric(15,4),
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
  id                 bigint primary key,          -- COS_CODIGO_ID
  pessoa_id          bigint references pessoa(id),
  banco_id           varchar(4),
  agencia_id         varchar(6),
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
  id               bigint primary key,            -- BOM_SEQUENCIA_ID (único)
  numero           bigint,                        -- BOM_CODIGO_ID (nº do borderô, por empresa)
  empresa_id       smallint references empresa(id),
  cedente_id       bigint references pessoa(id),
  conta_cedente_id bigint references conta_bancaria(id),
  nota_fiscal      text,
  tipo             char(1),                       -- BOM_TIPO
  situacao         char(1),                       -- BOM_SITUACAO (raw)
  origem           char(1),                       -- BOM_ORIGEM
  valor_titulos    numeric(15,2),
  valor_liquido    numeric(15,2),
  valor_comissao   numeric(15,2),
  valor_f_compra   numeric(15,2),
  valor_iof        numeric(15,2),
  valor_iss        numeric(15,2),
  valor_pis        numeric(15,2),
  valor_cofins     numeric(15,2),
  valor_csll       numeric(15,2),
  valor_irenda     numeric(15,2),
  valor_despesa    numeric(15,2),
  perc_iof         numeric(15,4),
  perc_desagio     numeric(15,4),
  perc_comissao    numeric(15,4),
  dt_digitacao     date,
  dt_movimentacao  date,
  dt_faturamento   date,
  pago             boolean,                       -- BOM_PAGO 'S'/'N'
  observacao       text,
  criado_em        timestamptz not null default now()
);
-- Atenção: BOM_CODIGO_ID (numero) NÃO é único — repete dentro da mesma empresa
-- ao longo dos anos. Único mesmo é o id (BOM_SEQUENCIA_ID). Índice só p/ busca.
create index if not exists ix_bordero_empresa_numero on bordero (empresa_id, numero);
create index if not exists ix_bordero_empresa on bordero (empresa_id);
create index if not exists ix_bordero_cedente on bordero (cedente_id);
create index if not exists ix_bordero_dt on bordero (dt_movimentacao);

create table if not exists titulo (
  id               bigint primary key,            -- BOD_CODIGO_ID
  bordero_id       bigint references bordero(id),  -- BOD_BORDERO_MESTRE_ID -> BOM_SEQUENCIA_ID
  sacado_id        bigint references pessoa(id),   -- BOD_SACADO_ID -> CSA_CODIGO_ID
  tipo_doc_id      integer references tipo_documento(id),
  portador_id      varchar(4),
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
  juros_boleto     numeric(15,2),
  multa_boleto     numeric(15,2),
  perc_juros       numeric(15,4),
  perc_desagio     numeric(15,4),
  qtd_dias         integer,
  situacao         char(1),                       -- BOD_SITUACAO: B=baixado, N=em carteira, C=cancelado, P=prorrogado
  tipo_juros       char(1),
  dt_vencimento    date,
  dt_baixa         date,
  dt_digitacao     date,
  dt_prorrogacao   date,
  nosso_numero     text,
  remessa          varchar(2),                    -- BOD_REMESSA
  banco_id         varchar(4),
  agencia_id       varchar(6),
  endossante_id    bigint references pessoa(id),
  -- cheque (quando o título é cheque)
  ch_comp          text,
  ch_conta         text,
  -- controle de cobrança (tique): amarelo = enviado ao banco, verde = retorno confirmado
  cobranca_remessa boolean not null default false,
  cobranca_retorno boolean not null default false,
  -- marca quando o sacado era o "coringa" (888.888.888-88) e foi trocado pelo cedente na migração
  era_coringa      boolean not null default false,
  criado_em        timestamptz not null default now()
);
create index if not exists ix_titulo_bordero on titulo (bordero_id);
create index if not exists ix_titulo_sacado on titulo (sacado_id);
create index if not exists ix_titulo_situacao on titulo (situacao);
create index if not exists ix_titulo_venc on titulo (dt_vencimento);
create index if not exists ix_titulo_numero on titulo (sacado_id, numero_doc);
