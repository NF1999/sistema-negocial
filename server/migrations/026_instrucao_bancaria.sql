-- Instruções bancárias (CNAB): além da entrada de título (ocorrência 01), a remessa
-- leva instruções sobre boletos já registrados no banco: baixa, alteração de vencimento,
-- abatimento, protesto, etc. Geradas automaticamente (prorrogação, baixa, recompra) ou
-- lançadas manualmente. Entram na próxima remessa, revisáveis antes de gerar.
create table if not exists instrucao_bancaria (
  id            serial primary key,
  titulo_id     bigint not null references titulo(id),
  ocorrencia    varchar(2) not null,            -- código CNAB (02 baixa, 04 abatimento, 06 alt. venc., 09 protesto, ...)
  descricao     text,                            -- rótulo legível da ocorrência
  nova_data     date,                            -- p/ alteração de vencimento (06)
  valor         numeric(14,2),                   -- p/ abatimento (04)
  status        varchar(1) not null default 'P',-- P pendente, E enviada, C cancelada
  remessa_id    bigint,                          -- cnab_remessa quando enviada
  origem        text,                            -- 'prorrogacao','baixa','recompra','manual'
  obs           text,
  criado_por    text,
  dt_criacao    timestamptz not null default now(),
  dt_envio      timestamptz
);
create index if not exists idx_instr_status on instrucao_bancaria(status);
create index if not exists idx_instr_titulo on instrucao_bancaria(titulo_id);
