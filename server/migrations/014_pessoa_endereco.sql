-- Endereço da pessoa (preenchido pela leitura de CNPJ na Receita, ou à mão)
alter table pessoa add column if not exists endereco text;
