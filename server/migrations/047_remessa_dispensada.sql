-- Permite retirar um boleto já emitido da lista de remessa (não enviar ao banco),
-- sem anular o boleto. Reversível (Retomar). Pedido do Leo 03/12.
alter table titulo add column if not exists remessa_dispensada    boolean default false;
alter table titulo add column if not exists remessa_dispensada_em  timestamptz;
