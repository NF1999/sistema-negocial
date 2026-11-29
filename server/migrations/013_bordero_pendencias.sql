-- Abatimento de pendências do cliente direto no borderô.
-- valor_pendencias (líquido): positivo reduz o que a factoring paga ao cedente
-- (pendências "cedente deve"), negativo aumenta (pendências "factoring deve").
alter table bordero add column if not exists valor_pendencias numeric(15,2) not null default 0;
-- juros de atualização cobrados na recompra (já somados em valor_recompra)
alter table bordero add column if not exists valor_recompra_juros numeric(15,2) not null default 0;
