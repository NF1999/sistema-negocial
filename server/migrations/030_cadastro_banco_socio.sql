-- Cadastro: dados bancários / PIX do cedente (p/ pagamento ao cedente) e sócio/responsável do cliente.
alter table pessoa add column if not exists socio_responsavel text;
alter table pessoa add column if not exists banco_nome   text;
alter table pessoa add column if not exists agencia       text;
alter table pessoa add column if not exists conta         text;
alter table pessoa add column if not exists pix_chave     text;
