-- CPF/CNPJ no banco só com os dígitos (a tela, os relatórios e os PDFs formatam: XXX.XXX.XXX-XX / XX.XXX.XXX/XXXX-XX).
-- Só mexe em valores que são números com pontuação; texto livre (ex.: "isento") fica como está.
update pessoa set cpf_cnpj = regexp_replace(cpf_cnpj, '\D', '', 'g')
 where cpf_cnpj ~ '[^0-9]' and cpf_cnpj ~ '^[0-9./\- ]+$';
update pessoa set resp_financeiro_cpf = regexp_replace(resp_financeiro_cpf, '\D', '', 'g')
 where resp_financeiro_cpf ~ '[^0-9]' and resp_financeiro_cpf ~ '^[0-9./\- ]+$';
update pessoa set fiador_cpf = regexp_replace(fiador_cpf, '\D', '', 'g')
 where fiador_cpf ~ '[^0-9]' and fiador_cpf ~ '^[0-9./\- ]+$';
