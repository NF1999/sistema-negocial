-- Anexos dos lançamentos da agenda (arquivos guardados no Google Drive, vinculados à ocorrência do dia)
create table if not exists agenda_anexo (
  id serial primary key,
  item_id integer not null references agenda_item(id) on delete cascade,
  dt_ocorrencia date not null,            -- dia da ocorrência (para itens que se repetem, cada dia tem os seus)
  drive_id text not null,                 -- id do arquivo no Google Drive
  nome text not null,
  mime text,
  tamanho bigint,
  link text,                              -- link de visualização no Drive
  criado_por text,
  criado_em timestamptz not null default now(),
  excluido_em timestamptz,
  excluido_por text
);
create index if not exists idx_agenda_anexo_item on agenda_anexo(item_id, dt_ocorrencia) where excluido_em is null;
