-- Baixa de juros (pedido do Leo, 07/12/2026): recebe só parte dos juros, sem abater o principal.
-- Os juros vencidos que não foram pagos ficam "pendentes" no título e entram na próxima
-- baixa, liquidação, prorrogação ou recompra.
--   jpend_gerado: juros que ficaram pendentes nesta baixa de juros
--   jpend_pago:   juros pendentes (de baixas de juros anteriores) quitados neste pagamento
--   pendencia.jpend_titulo: juros pendentes do título levados para a pendência da prorrogação
-- Juros pendentes do título = soma(gerado − pago) das baixas não estornadas − soma(jpend_titulo).
alter table baixa_titulo add column if not exists jpend_gerado numeric(15,2) not null default 0;
alter table baixa_titulo add column if not exists jpend_pago numeric(15,2) not null default 0;
alter table pendencia add column if not exists jpend_titulo numeric(15,2) not null default 0;
create index if not exists ix_pendencia_jpend_titulo on pendencia(titulo_id) where jpend_titulo > 0;
