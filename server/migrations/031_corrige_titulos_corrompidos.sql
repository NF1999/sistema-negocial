-- Correção de títulos com qtd_dias corrompido na migração da Cuper, que explodiu o
-- deságio composto (ex.: R$ 181 bi num título de R$ 2.000) e poluía o Financeiro/Cedente.
-- Só corrige onde as datas estão sãs (vencimento coerente com a digitação) e o valor
-- ainda está corrompido (deságio > 50x o valor do título). Valores recalculados com o
-- mesmo motor do sistema (server/calc.js), arredondados a centavos como a Cuper.
-- Idempotente: a guarda "> valor_titulo*50" torna re-execução um no-op.
-- O título 1062 (borderô 155) NÃO é corrigido aqui: a própria data de vencimento veio
-- errada (2027) e precisa ser confirmada na Cuper. O 281438 é um lançamento válido.

-- 540261: valor 2.000,00 · 6%/mês · 39 dias (19/11/2026 a 28/12/2026)
update titulo set qtd_dias = 39,
       valor_f_compra = 162.08, valor_comissao = 13.04, valor_iof = 10.95, valor_liquido = 1808.73
 where id = 540261 and coalesce(valor_f_compra,0) > coalesce(valor_titulo,0) * 50;

-- 398476: valor 5.800,00 · 4%/mês · 31 dias (06/09/2013 a 05/10/2013)
update titulo set qtd_dias = 31,
       valor_f_compra = 244.59, valor_comissao = 0.00, valor_iof = 21.11, valor_liquido = 5534.30
 where id = 398476 and coalesce(valor_f_compra,0) > coalesce(valor_titulo,0) * 50;
