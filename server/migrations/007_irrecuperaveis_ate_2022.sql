-- Pedido do Leo (28/11, confirmado no cartão): mover os títulos EM CARTEIRA (situacao='N')
-- vencidos até 08/10/2022 para IRRECUPERÁVEL (situacao='I'), para limparem a tela de carteira.
-- Reversível: para desfazer, voltar 'I' -> 'N' nesses títulos. Só o sistema novo; Cuper intacta.
-- Esperado (espelho local em 28/11): ~3.992 títulos. Os agregados do borderô não mudam
-- (recalcBordero soma situacao <> 'C'), então o líquido dos borderôs permanece.
update titulo set situacao = 'I'
 where situacao = 'N' and dt_vencimento <= '2022-10-08';
