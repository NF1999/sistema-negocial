-- Decisão do Leo (29/11): títulos ainda em carteira, vencidos há mais de 3 anos,
-- passam a "Irrecuperável" (situacao_cobranca_id = 9), saindo da carteira/emissão.
-- Reversível: basta voltar a situação de cobrança do título.
update titulo
   set situacao_cobranca_id = 9
 where situacao in ('N','P')
   and coalesce(situacao_cobranca_id,1) = 1
   and dt_vencimento < current_date - interval '3 years';
