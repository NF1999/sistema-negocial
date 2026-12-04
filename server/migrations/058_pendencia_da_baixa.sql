-- Liquidação com "Gerar pendência da diferença": o título quita e o que faltou vira pendência do cedente.
-- baixa_titulo_id liga a pendência à baixa que a gerou (estornar a baixa apaga a pendência ainda em aberto).
alter table pendencia add column if not exists baixa_titulo_id bigint;
alter table pendencia add column if not exists dt_vencimento date;   -- mesma coluna da migração 057 (if not exists)
create index if not exists idx_pendencia_baixa_titulo on pendencia(baixa_titulo_id);
