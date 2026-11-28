-- "Situação do título" (cobrança): lista única, editável em UTILITÁRIOS, que o Leo filtra
-- e troca por título (Em carteira, Negativado na Serasa, Retirado da Serasa, Cartório, etc.).
-- 'esconde' = some da carteira/telas por padrão (só Irrecuperável, por ora).
create table if not exists situacao_cobranca (
  id      serial primary key,
  nome    text not null unique,
  ordem   integer not null default 0,
  esconde boolean not null default false,
  ativo   boolean not null default true
);

insert into situacao_cobranca (nome, ordem, esconde) values
  ('Em carteira', 1, false),
  ('Acordo financeiro', 2, false),
  ('Cheque reapresentado', 3, false),
  ('Cheque devolvido', 4, false),
  ('Acordo jurídico', 5, false),
  ('Cartório / protesto', 6, false),
  ('Negativado na Serasa', 7, false),
  ('Retirado da Serasa', 8, false),
  ('Irrecuperável', 9, true)
on conflict (nome) do nothing;

alter table titulo add column if not exists situacao_cobranca_id integer references situacao_cobranca(id);

-- Backfill: os que estavam como irrecuperável (lifecycle 'I', migração 007) passam a ter a
-- SITUAÇÃO 'Irrecuperável' e voltam o ciclo para 'N' (em carteira), pois agora quem esconde
-- da tela é a situação (esconde=true), não o ciclo. Assim o ciclo fica só N/P/B/C.
update titulo set situacao = 'N',
       situacao_cobranca_id = (select id from situacao_cobranca where nome='Irrecuperável')
 where situacao = 'I';

-- Todos os demais sem situação definida entram como 'Em carteira'.
update titulo set situacao_cobranca_id = (select id from situacao_cobranca where nome='Em carteira')
 where situacao_cobranca_id is null;
