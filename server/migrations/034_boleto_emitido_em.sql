-- Marca quando um boleto foi emitido POR ESTE sistema (botão Emissão de boletos).
-- Os títulos migrados da Cuper já trazem nosso_numero, então nosso_numero não serve para
-- dizer "emitido aqui". A Segunda via passa a mostrar só quem tem boleto_emitido_em preenchido.
alter table titulo add column if not exists boleto_emitido_em timestamptz;
