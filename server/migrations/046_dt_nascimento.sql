-- Data de nascimento da pessoa física (qualificação no contrato de fomento). Opcional, só aditiva.
alter table pessoa add column if not exists dt_nascimento date;
