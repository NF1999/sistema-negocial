-- "Não emitir boleto pelo sistema" (ex.: emitido direto no banco). Tira o título
-- da lista de emissão; o estorno (boleto_dispensado=false) devolve à lista.
alter table titulo add column if not exists boleto_dispensado boolean not null default false;
alter table titulo add column if not exists boleto_dispensado_em timestamptz;
