-- Títulos sem "situação de cobrança" (pedido do Leo, 07/12/2026: 3 títulos em carteira do cedente GP
-- só apareciam com "Cobrança: todas"). Os títulos trazidos da Cuper na migração final de 02/12
-- entraram sem situacao_cobranca_id (a migração 009 só preencheu os que existiam antes), então
-- não batiam com o filtro padrão "Em carteira" e não apareciam na Baixa/Prorrogação/Boletos.
-- 1) preenche os que estão vazios com "Em carteira";
-- 2) põe "Em carteira" como padrão da coluna, para nenhum título novo (inclusive de uma nova
--    importação da Cuper) ficar sem situação de cobrança.
update titulo set situacao_cobranca_id = (select id from situacao_cobranca where nome='Em carteira')
 where situacao_cobranca_id is null;

do $$
declare v integer;
begin
  select id into v from situacao_cobranca where nome = 'Em carteira';
  if v is not null then
    execute format('alter table titulo alter column situacao_cobranca_id set default %s', v);
  end if;
end $$;
