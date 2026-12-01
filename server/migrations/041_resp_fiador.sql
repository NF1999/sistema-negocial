-- Responsável financeiro (obrigatório p/ gerar contrato) e fiador (opcional) do cedente.
alter table pessoa add column if not exists resp_financeiro_nome text;
alter table pessoa add column if not exists resp_financeiro_cpf  text;
alter table pessoa add column if not exists fiador_nome          text;
alter table pessoa add column if not exists fiador_cpf           text;
