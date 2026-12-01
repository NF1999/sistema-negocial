-- ============================================================================
-- Passos de DELTA do refresh da Cuper.
-- Pré-requisito: a tabela temporária _cuper_td já populada com o estado atual
-- de cada título na Cuper (id, situacao, valor_baixa, saldo_devedor, dt_baixa,
-- dt_prorrogacao, juros, multa, valor_titulo).
--
-- Filosofia: a carga principal é ADITIVA (on conflict do nothing) e já trouxe
-- tudo que é novo. Aqui só ATUALIZAMOS títulos que já existiam e cujo estado de
-- baixa mudou na Cuper, PRESERVANDO os ajustes feitos no sistema novo:
--   - não toca em cancelados ('C') do sistema;
--   - preserva irrecuperáveis (situacao='I' da 007 e situacao_cobranca_id=9 da 029);
--   - não toca em títulos com baixa feita no sistema novo (baixa_titulo não-migração)
--     nem em recompras do sistema novo (recompra_bordero_id);
--   - só atualiza quando algum campo de baixa realmente mudou.
-- ============================================================================

-- 1) Atualiza os campos de baixa dos títulos existentes que mudaram na Cuper.
update titulo t set
  situacao        = ct.situacao,
  valor_baixa     = ct.valor_baixa,
  saldo_devedor   = ct.saldo_devedor,
  dt_baixa        = ct.dt_baixa,
  dt_prorrogacao  = ct.dt_prorrogacao,
  valor_juros     = coalesce(ct.juros, t.valor_juros),
  valor_multa     = coalesce(ct.multa, t.valor_multa),
  juros_boleto    = coalesce(ct.juros, t.juros_boleto),
  multa_boleto    = coalesce(ct.multa, t.multa_boleto),
  sit_ant_baixa   = case when ct.situacao = 'B' and t.situacao in ('N','P')
                         then t.situacao else t.sit_ant_baixa end
from _cuper_td ct
where ct.id = t.id
  and t.situacao <> 'C'
  and coalesce(t.situacao,'') <> 'I'
  and coalesce(t.situacao_cobranca_id,0) <> 9
  and t.recompra_bordero_id is null
  and not exists (
        select 1 from baixa_titulo b
         where b.titulo_id = t.id and b.estornado = false
           and coalesce(b.criado_por,'') not in ('migração','migração-refresh'))
  and (
        t.situacao is distinct from ct.situacao
     or coalesce(t.valor_baixa, -1)   is distinct from coalesce(ct.valor_baixa, -1)
     or coalesce(t.saldo_devedor, -1) is distinct from coalesce(ct.saldo_devedor, -1)
     or t.dt_baixa is distinct from ct.dt_baixa
     or t.dt_prorrogacao is distinct from ct.dt_prorrogacao
  );

-- 2) Sintetiza baixa_titulo para títulos agora baixados/parciais que ainda não têm
--    registro (espelha a lógica da migração 035, para o recalc do sistema novo
--    continuar coerente). principal = quanto abateu o saldo = valor_titulo - saldo.
insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, multa, principal, pagante, tipo, origem, criado_por)
select t.id,
       coalesce(t.dt_baixa, current_date),
       coalesce(t.valor_baixa, t.valor_titulo),
       coalesce(t.juros_boleto, 0),
       coalesce(t.multa_boleto, 0),
       greatest(0, coalesce(t.valor_titulo,0) - coalesce(t.saldo_devedor,0)),
       coalesce(t.baixa_pagante, 'sacado'),
       case when t.situacao = 'B' then 'total' else 'parcial' end,
       'baixa',
       'migração-refresh'
  from titulo t
 where t.situacao in ('B','N','P')
   and coalesce(t.valor_baixa,0) > 0
   and not exists (select 1 from baixa_titulo b where b.titulo_id = t.id and b.estornado = false);
