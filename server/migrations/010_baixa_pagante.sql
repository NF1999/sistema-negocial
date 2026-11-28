-- Quem pagou na baixa/liquidação feita fora de um borderô (sacado ou cedente),
-- para o comprovante em PDF que o Leo manda ao pagante.
alter table titulo add column if not exists baixa_pagante text;
