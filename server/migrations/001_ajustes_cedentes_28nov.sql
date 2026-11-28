-- Ajustes de cadastro pedidos pelo Leo em 28/11 (só no sistema novo; Cuper intacta).

-- Campo de inatividade de cedente/sacado (derivado da regra, guardado).
alter table pessoa add column if not exists inativo boolean not null default false;

-- #2: transferir o cedente JOÃO RAIMUNDO DA SILVA SOUZA (PF, CPF 89755723587)
-- para a PJ MULTIGRÃOS INDÚSTRIA E COMÉRCIO DE ALIMENTOS LTDA (CNPJ 11513432000112).
-- A PJ vira cedente com os parâmetros (taxas/limites/prazos) do João;
-- todos os borderôs do João passam para a Multigrãos; o João fica só como sacado.
update pessoa dst set
  eh_cedente      = true,
  taxa_fator      = src.taxa_fator,
  taxa_comissao   = src.taxa_comissao,
  taxa_juros      = src.taxa_juros,
  taxa_desagio    = src.taxa_desagio,
  taxa_prorroga   = src.taxa_prorroga,
  limite          = src.limite,
  limite_utilizado= src.limite_utilizado,
  prazo_maximo    = src.prazo_maximo,
  prazo_minimo    = src.prazo_minimo,
  dt_contrato     = coalesce(src.dt_contrato, dst.dt_contrato)
from pessoa src
where dst.cpf_cnpj = '11513432000112' and src.cpf_cnpj = '89755723587';

update bordero set cedente_id = (select id from pessoa where cpf_cnpj = '11513432000112')
 where cedente_id = (select id from pessoa where cpf_cnpj = '89755723587');

update pessoa set eh_cedente = false, eh_sacado = true
 where cpf_cnpj = '89755723587';

-- #1: cedentes marcados como Bloqueado só por não existir "inativo" na Cuper,
-- e que não têm nenhum título em aberto, passam a Inativo (tira o bloqueio),
-- para não parecer CNPJ ruim.
update pessoa p set inativo = true, status = 'N'
 where p.eh_cedente and p.status = 'B'
   and not exists (
     select 1 from bordero b join titulo t on t.bordero_id = b.id
      where b.cedente_id = p.id and t.situacao in ('N','P')
   );
