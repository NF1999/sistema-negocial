-- Arquivos lidos ao lançar títulos (foto, PDF, XML de NF) guardados por borderô/simulação.
-- Simulação: os bytes ficam aqui esperando; quando vira borderô, vão para o Google Drive em
-- "Borderôs/<Negocial|NF>/<nº do borderô> — <cedente>". Depois de enviados, os bytes são apagados
-- do banco (fica só o link do Drive). Se o Drive falhar, os bytes ficam para nova tentativa.
create table if not exists bordero_arquivo (
  id          bigserial primary key,
  bordero_id  bigint not null references bordero(id) on delete cascade,
  nome        text not null,
  mime        text,
  tamanho     integer,
  conteudo    bytea,
  drive_id    text,
  drive_link  text,
  enviado_em  timestamptz,
  erro        text,
  criado_em   timestamptz not null default now()
);
create index if not exists idx_bordero_arquivo_bordero on bordero_arquivo(bordero_id);
alter table bordero add column if not exists drive_pasta_id text;
