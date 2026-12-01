-- Documentos do cedente guardados na empresa (marcados no cadastro).
-- Obrigatórios (amarelo, geram aviso de pendência ao usar o cedente num borderô):
alter table pessoa add column if not exists doc_contrato_social   boolean not null default false;
alter table pessoa add column if not exists doc_contrato_fomento  boolean not null default false;
alter table pessoa add column if not exists doc_id_socios         boolean not null default false;
alter table pessoa add column if not exists doc_cartao_cnpj       boolean not null default false;
-- Opcionais (azul, sem aviso):
alter table pessoa add column if not exists doc_comprov_endereco  boolean not null default false;
alter table pessoa add column if not exists doc_mov_financeira    boolean not null default false;
alter table pessoa add column if not exists doc_id_representante  boolean not null default false;
