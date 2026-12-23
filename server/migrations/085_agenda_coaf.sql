-- Agenda: comunicação de não ocorrência ao Coaf (pedido do Leo, 23/12/2026).
-- Prazo legal: 31/01 de cada ano, sobre o ano anterior. Repete todo ano, sem fim,
-- e antecipa para o dia útil anterior (31/01/2027 é domingo: aparece em 29/01).
-- Tipo P para poder ser ticado: sem o tique, entra no pop-up de atrasados ao entrar no sistema.
insert into agenda_item (tipo, assunto, dt_base, recorrencia, intervalo, fim_semana, tag_id, criado_por)
select 'P', 'COAF: enviar a comunicação de não ocorrência do ano anterior (prazo final 31/01)',
       date '2027-01-31', 'A', 1, 'A',
       (select id from agenda_tag where nome = 'Vencimentos' and ativo order by id limit 1),
       'Sistema'
 where not exists (select 1 from agenda_item where ativo and recorrencia = 'A' and assunto ilike '%coaf%');
