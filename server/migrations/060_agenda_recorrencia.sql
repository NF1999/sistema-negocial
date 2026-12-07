-- Agenda: recorrência completa (a cada N, até data / após N vezes / sem fim) e edição por ocorrência.
alter table agenda_item add column if not exists intervalo integer not null default 1; -- a cada N (dias/semanas/meses...)
alter table agenda_item add column if not exists dt_fim date;      -- última data nominal da série (null = sem fim)
alter table agenda_item add column if not exists n_vezes integer;  -- quando o fim foi escolhido como "após N vezes" (só para mostrar)
alter table agenda_item add column if not exists serie_id integer; -- id do item que originou a série (quando a série foi dividida)

-- ocorrências puladas de uma série (editadas/excluídas "só este")
create table if not exists agenda_excecao (
  item_id integer not null references agenda_item(id) on delete cascade,
  dt_nominal date not null,
  primary key (item_id, dt_nominal)
);
