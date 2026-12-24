-- Pedido do Leo (24/12/2026): o borderô confirmado passa a ficar como pago ao cedente sozinho, e os que
-- estavam pendentes na tela "Pagamento ao cedente" (borderôs desde 01/12/2026) entram como pagos.
-- Data = data do borderô; valor = líquido - recompra - pendências. Simulação e cancelado ficam de fora.
-- Reversível: forma_pagamento = 'Baixa automática (registro em lote)' identifica estas linhas.
update bordero
   set pago = true,
       dt_pagamento = dt_movimentacao,
       valor_pago = greatest(round(coalesce(valor_liquido,0)-coalesce(valor_recompra,0)-coalesce(valor_pendencias,0),2),0),
       forma_pagamento = 'Baixa automática (registro em lote)'
 where pago is not true
   and simulacao is not true
   and situacao <> 'C'
   and dt_movimentacao >= date '2026-12-01'
   and coalesce(valor_liquido,0)-coalesce(valor_recompra,0) > 0.005;
