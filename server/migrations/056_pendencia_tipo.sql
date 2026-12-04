-- Tipo da pendência lançada contra o cedente:
--   'D' = dívida (juros de prorrogação, tarifas etc.) -> conta como receita no Financeiro/Cedente
--   'A' = adiantamento (dinheiro adiantado ao cliente)  -> não é receita
alter table pendencia add column if not exists tipo char(1);
-- as já existentes em que o cedente deve passam a ser dívida (inclui as automáticas de prorrogação)
update pendencia set tipo = 'D' where tipo is null and sentido = 'C';
