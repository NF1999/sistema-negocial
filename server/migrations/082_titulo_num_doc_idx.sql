-- Busca pelo número do título (Consulta, Baixa/liquidação, Prorrogação) — pedido do Leo, 17/12/2026.
-- A busca virou EXATA (com as parcelas 3540-A, -B quando digita só 3540) e passou a usar este índice
-- sobre o número normalizado (maiúsculo, só letras/dígitos, sem zeros à esquerda). Antes era um
-- "contém" (like '%num%') que lia os 440 mil títulos a cada letra digitada.
-- A expressão é a MESMA de NUM_DOC_NORM_SQL em server/routes/operacoes.js (precisa ser idêntica).
create index if not exists titulo_num_doc_norm_idx
  on titulo ((regexp_replace(regexp_replace(upper(coalesce(numero_doc,'')), '[^0-9A-Z]', '', 'g'), '^0+(?=.)', '')) text_pattern_ops);
analyze titulo;
