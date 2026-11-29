-- Recompra de vencidos lançada junto com um borderô novo: valor que o cedente
-- recompra (títulos antigos vencidos), descontado do líquido a pagar a ele.
alter table bordero add column if not exists valor_recompra numeric(15,2) not null default 0;
