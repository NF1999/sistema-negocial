-- Envio do borderô ao cedente: guarda o resultado de cada tentativa (pedido do Leo, 07/12/2026)
-- ok=false + erro quando o envio falha; aceitos/recusados = o que o servidor de e-mail respondeu (inclui o Cco).
alter table bordero_envio_cedente add column if not exists ok boolean not null default true;
alter table bordero_envio_cedente add column if not exists erro text;
alter table bordero_envio_cedente add column if not exists aceitos text[];
alter table bordero_envio_cedente add column if not exists recusados text[];
alter table bordero_envio_cedente add column if not exists resposta text;
