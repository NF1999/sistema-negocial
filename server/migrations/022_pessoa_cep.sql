-- Campos estruturados de endereço do sacado (necessários para registro de boleto no banco).
alter table pessoa add column if not exists cep varchar(8);
alter table pessoa add column if not exists cidade text;
alter table pessoa add column if not exists uf varchar(2);

-- Backfill do CEP a partir do texto livre de endereço, onde houver um padrão 00000-000 / 00000000.
update pessoa
   set cep = regexp_replace(substring(endereco from '(\d{5}-?\d{3})'), '\D', '', 'g')
 where cep is null
   and endereco ~ '\d{5}-?\d{3}';
