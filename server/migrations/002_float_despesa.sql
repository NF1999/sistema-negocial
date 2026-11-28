-- Float e taxa/despesa padrão por cedente (a Cuper não tem float padrão por cedente),
-- e float por título (editável no lançamento e no modo Alterar).
alter table pessoa add column if not exists float_padrao integer not null default 0;
alter table pessoa add column if not exists taxa_despesa numeric(14,2) not null default 0;
alter table titulo add column if not exists float_dias integer not null default 0;
