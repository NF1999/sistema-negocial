-- Contas recorrentes com as mesmas opções de repetição da agenda.
-- regra 'serie' = repetição livre (a cada N dias/dias úteis/semanas/decêndios/meses/último dia útil/anos),
-- lançada na agenda como um lançamento que se repete (agenda_item ligado por item_id).
-- As regras antigas ('dia', 'ultimo_util', 'iof') continuam no preenchimento anual até serem editadas.
alter table conta_recorrente add column if not exists recorrencia varchar(4);
alter table conta_recorrente add column if not exists intervalo integer not null default 1;
alter table conta_recorrente add column if not exists dt_inicio date;
alter table conta_recorrente add column if not exists dt_fim date;
alter table conta_recorrente add column if not exists n_vezes integer;
alter table conta_recorrente add column if not exists fim_semana char(1) default 'A';
alter table conta_recorrente add column if not exists hora text;
alter table conta_recorrente add column if not exists item_id integer;
