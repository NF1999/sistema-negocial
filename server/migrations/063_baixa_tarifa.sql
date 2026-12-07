-- Tarifa do título na Baixa/Liquidação (pedido do Leo, 07/12/2026): antes ele lançava a tarifa
-- dentro de Juros. Fica separada no pagamento; no título (juros_boleto) entra somada aos juros,
-- para os relatórios de receita continuarem contando.
alter table baixa_titulo add column if not exists tarifa numeric(15,2) not null default 0;
