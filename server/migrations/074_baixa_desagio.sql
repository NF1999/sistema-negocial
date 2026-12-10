-- Deságio concedido na Baixa/Liquidação (pedido do Leo, 10/12/2026): desconto dado ao pagar
-- (ex.: título pago antes do vencimento). Abate o saldo do título sem entrar no valor recebido
-- e DIMINUI a receita no relatório Financeiro/Cedente.
alter table baixa_titulo add column if not exists desagio numeric(15,2) not null default 0;
