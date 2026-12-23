-- Pagamentos lidos do arquivo retorno (Bradesco) passam a ter registro em baixa_titulo, para aparecer
-- na aba Liquidações da Integração contábil (pedido do Leo, 23/12/2026). Aqui: os já aplicados.
-- Títulos baixados na Cuper também têm cobranca_retorno: a data de corte (migração final em 02/12/2026) deixa
-- só o que foi baixado neste sistema.
-- O log do retorno não guarda título a título se foi pagamento ou só baixa do banco (ocorrências 09/10).
-- Baixa do banco grava sempre valor cheio e juros zero; por isso esses só entram se nenhum retorno
-- teve baixa sem pagamento. Os demais são pagamento com certeza.
insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, principal, pagante, tipo, origem, criado_por)
select t.id, t.dt_baixa, coalesce(t.valor_baixa, t.valor_titulo), coalesce(t.juros_boleto, 0),
       t.valor_titulo - coalesce(b.principal, 0), 'sacado', 'total', 'retorno', 'migração'
  from titulo t
  left join lateral (select sum(x.principal) as principal from baixa_titulo x
                      where x.titulo_id = t.id and x.estornado = false) b on true
 where t.situacao = 'B' and t.cobranca_retorno and t.dt_baixa >= date '2026-12-03'
   and exists (select 1 from cnab_retorno)
   and t.valor_titulo - coalesce(b.principal, 0) > 0.005
   and (coalesce(t.juros_boleto, 0) > 0
        or abs(coalesce(t.valor_baixa, t.valor_titulo) - t.valor_titulo) > 0.005
        or not exists (select 1 from cnab_retorno r where r.qtd_baixados > 0));
