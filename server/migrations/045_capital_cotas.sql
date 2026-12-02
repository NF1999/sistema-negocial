-- Dados societários do cedente usados no contrato de fomento:
-- capital social (limite da fiança) e percentual de cotas do responsável/sócio.
alter table pessoa add column if not exists capital_social   numeric(15,2);
alter table pessoa add column if not exists percentual_cotas  numeric(6,2);
