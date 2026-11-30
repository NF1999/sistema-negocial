-- Taxas por tipo de documento no cadastro do cedente.
-- Duplicata tem uma taxa, cheque outra, etc. As taxas gerais em pessoa.* continuam
-- valendo como padrão/fallback (ex.: tipo sem taxa específica usa o padrão do cedente).
create table if not exists pessoa_taxa_tipo (
  pessoa_id     bigint not null references pessoa(id) on delete cascade,
  tipo_doc_id   integer not null references tipo_documento(id),
  taxa_fator    numeric(10,4),  -- deságio % a.m.
  taxa_comissao numeric(10,4),  -- ad valorem %
  taxa_juros    numeric(10,4),
  taxa_prorroga numeric(10,4),
  taxa_despesa  numeric(14,2),
  float_padrao  integer,
  primary key (pessoa_id, tipo_doc_id)
);
