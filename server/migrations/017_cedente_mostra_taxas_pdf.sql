-- Opção no cadastro do cedente: mostrar as taxas (deságio/ad valorem) no PDF do borderô.
-- Por padrão desmarcado (nunca mostra as taxas), como pedido.
alter table pessoa add column if not exists mostra_taxas_pdf boolean not null default false;
