-- Dados de pessoa física usados na qualificação do contrato de fomento
-- (quando a PF é responsável financeiro ou fiador de um cedente). Todos opcionais.
alter table pessoa add column if not exists profissao    text;
alter table pessoa add column if not exists estado_civil text;
alter table pessoa add column if not exists naturalidade text;
alter table pessoa add column if not exists nacionalidade text;
alter table pessoa add column if not exists rg           text;
