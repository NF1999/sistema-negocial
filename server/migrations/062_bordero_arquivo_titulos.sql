-- Aviso de cessão por e-mail com anexos (pedido do Leo, 07/12/2026): cada arquivo lido no borderô
-- (XML/PDF da NF, pedido, foto) guarda de quais títulos e sacados ele veio, para o aviso ao sacado
-- já anexar sozinho a NF certa, buscando no Google Drive.
alter table bordero_arquivo add column if not exists docs text[];
alter table bordero_arquivo add column if not exists sacado_ids bigint[];
