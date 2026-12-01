-- Pedido do Leo (01/12): títulos vencidos de 01/01/1999 a 15/09/2022 que ainda estão
-- "em carteira" (situação de cobrança = 1) passam a "Irrecuperável" (situacao_cobranca_id = 9),
-- para não aparecerem mais em Prorrogação de título, Baixa etc.
-- Complementa a 024 (que pegou os vencidos há mais de 3 anos). Reversível: basta voltar a cobrança.
update titulo
   set situacao_cobranca_id = 9
 where situacao in ('N','P')
   and coalesce(situacao_cobranca_id,1) = 1
   and dt_vencimento between date '1999-01-01' and date '2022-09-15';
