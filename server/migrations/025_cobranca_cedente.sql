-- Cobrança de vencidos para cedentes: permite registrar envio por cedente
-- (além de por sacado). sacado_id passa a aceitar nulo quando o alvo é o cedente.
alter table cobranca_envio alter column sacado_id drop not null;
alter table cobranca_envio add column if not exists cedente_id bigint;
create index if not exists idx_cobranca_cedente on cobranca_envio(cedente_id);
