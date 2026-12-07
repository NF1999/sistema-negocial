-- Aviso de cessão por e-mail (07/12/2026): o Leo não tinha como saber se o 1º e-mail saiu.
-- Cada envio guarda de que conta saiu, para quem, os anexos e se a cópia foi para Enviados.
alter table aviso_cessao add column if not exists email_de text;
alter table aviso_cessao add column if not exists email_para text;
alter table aviso_cessao add column if not exists email_cco text;
alter table aviso_cessao add column if not exists anexos text[];
alter table aviso_cessao add column if not exists enviados text;   -- pasta onde ficou a cópia, ou o motivo de não ter ficado
alter table aviso_cessao add column if not exists message_id text;
