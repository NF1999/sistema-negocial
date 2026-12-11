-- Foto do usuário (pedido do Leo, 11/12/2026): aparece no círculo do topo em qualquer computador.
-- Guardada como data URL JPEG já recortada (256x256, ~20-40 KB).
alter table usuario add column if not exists foto text;
