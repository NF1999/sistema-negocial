-- Parâmetros da empresa: campos de endereço, contato e PIX para Negocial e NF.
alter table empresa add column if not exists endereco text;
alter table empresa add column if not exists bairro   text;
alter table empresa add column if not exists cidade   text;
alter table empresa add column if not exists uf       char(2);
alter table empresa add column if not exists cep      text;
alter table empresa add column if not exists telefone text;
alter table empresa add column if not exists email    text;
alter table empresa add column if not exists pix_chave text;

-- Semeia a chave PIX da Negocial (oficial) com o CNPJ, quando ainda vazia.
update empresa set pix_chave = cnpj where oficial = true and (pix_chave is null or pix_chave = '');

-- A NF (não oficial) fica SEM CNPJ (decisão do Leo): não aparece nos documentos da NF.
update empresa set cnpj = null where oficial = false;
