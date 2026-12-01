-- Agenda: ponto amarelo (não azul) e legenda/cor editáveis por conta recorrente.

-- 1) O "ponto azul" da agenda era a tag "Pagamentos" (#5aa0e6). Vira amarelo.
update agenda_tag set cor = '#F5C518' where nome = 'Pagamentos';

-- 2) Cada conta recorrente passa a ter legenda (nome da tag) e cor próprias e editáveis.
alter table conta_recorrente add column if not exists tag_nome text;
alter table conta_recorrente add column if not exists tag_cor  text;

-- backfill a partir do que existia (pessoal = Joel/vermelho; o resto = Pagamentos/amarelo)
update conta_recorrente
   set tag_nome = coalesce(tag_nome, case when pessoal then 'Joel (pessoal)' else 'Pagamentos' end),
       tag_cor  = coalesce(tag_cor,  case when pessoal then '#e0556a' else '#F5C518' end)
 where tag_nome is null or tag_cor is null;
