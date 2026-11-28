-- Pagamento ao cedente: registrar quando a Negocial/NF paga o cedente pelo borderô
-- (o líquido do borderô). bordero.pago já existe; acrescenta data, valor e forma.
alter table bordero add column if not exists dt_pagamento   date;
alter table bordero add column if not exists valor_pago      numeric(14,2);
alter table bordero add column if not exists forma_pagamento text;
