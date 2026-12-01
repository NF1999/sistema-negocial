-- Marcação da checagem de situação cadastral na Receita (consulta em lote de sacados).
-- receita_situacao guarda o último status lido (ATIVA, BAIXADA, INAPTA, SUSPENSA, NULA, NÃO ENCONTRADA);
-- receita_checada_em evita reconsultar quem já foi verificado. Nada aqui muda dados de títulos.
alter table pessoa add column if not exists receita_situacao text;
alter table pessoa add column if not exists receita_checada_em timestamptz;

-- acelera o filtro "sacado sem título em aberto" sobre ~28 mil sacados
create index if not exists ix_titulo_sacado_aberto on titulo(sacado_id) where situacao in ('N','P');
