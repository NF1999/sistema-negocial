-- Inscrição estadual do cadastro (lida da NF-e ao importar no borderô, ou digitada). Opcional, só aditiva.
alter table pessoa add column if not exists inscricao_estadual text;
