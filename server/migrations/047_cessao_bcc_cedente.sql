-- Cedente: no e-mail do aviso de cessão aos sacados (com boletos e/ou NFs), mandar cópia oculta (Cco) ao cedente.
alter table pessoa add column if not exists cessao_bcc_cedente boolean not null default false;
