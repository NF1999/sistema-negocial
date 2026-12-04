-- Busca de sacado/cedente por qualquer parte do nome (pedido do Leo, 04/12/2026).
-- f_busca(): minúsculas e sem acento (translate é imutável e não depende da extensão unaccent).
-- f_busca_doc(): CPF/CNPJ só com dígitos.
-- Índices trigram (pg_trgm) deixam o "contém" rápido mesmo com a base grande; se a extensão
-- não puder ser criada, a busca continua funcionando (só sem índice).
create or replace function f_busca(text) returns text
  language sql immutable parallel safe as
$$ select lower(translate(coalesce($1,''),
     'ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑáàâãäéèêëíìîïóòôõöúùûüçñ',
     'AAAAAEEEEIIIIOOOOOUUUUCNaaaaaeeeeiiiiooooouuuucn')) $$;

create or replace function f_busca_doc(text) returns text
  language sql immutable parallel safe as
$$ select regexp_replace(coalesce($1,''), '\D', '', 'g') $$;

do $$
begin
  begin
    create extension if not exists pg_trgm;
  exception when others then
    raise notice 'pg_trgm indisponível: busca sem índice (%).', sqlerrm;
  end;
  if exists (select 1 from pg_extension where extname = 'pg_trgm') then
    execute 'create index if not exists pessoa_nome_busca_trgm on pessoa using gin (f_busca(nome) gin_trgm_ops)';
    execute 'create index if not exists pessoa_fantasia_busca_trgm on pessoa using gin (f_busca(nome_fantasia) gin_trgm_ops)';
    execute 'create index if not exists pessoa_doc_busca_trgm on pessoa using gin (f_busca_doc(cpf_cnpj) gin_trgm_ops)';
  end if;
end $$;

analyze pessoa;
