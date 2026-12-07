-- Envio do borderô ao cedente por e-mail (pedido do Leo, 07/12/2026): botão na Movimentação de borderô.
create table if not exists bordero_envio_cedente (
  id          bigserial primary key,
  bordero_id  bigint not null references bordero(id) on delete cascade,
  dt_envio    timestamptz not null default now(),
  criado_por  text,
  email_de    text,
  email_para  text,
  email_cco   text,
  assunto     text,
  texto       text,
  anexos      text[],
  enviados    text,
  message_id  text
);
create index if not exists ix_bordero_envio_cedente_bordero on bordero_envio_cedente(bordero_id, dt_envio desc);
