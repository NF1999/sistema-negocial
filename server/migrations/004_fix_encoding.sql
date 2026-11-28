-- Correção de codificação: o caractere Ç veio do banco antigo (CP850) como € (U+20AC).
-- Leo autorizou corrigir. Só o € está quebrado; os demais acentos (Ç, Ã, Õ, Á...) já estão corretos.
update pessoa          set nome          = replace(nome,'€','Ç')          where nome          like '%€%';
update pessoa          set nome_fantasia = replace(nome_fantasia,'€','Ç') where nome_fantasia like '%€%';
update pessoa          set obs           = replace(obs,'€','Ç')           where obs           like '%€%';
update bordero         set observacao    = replace(observacao,'€','Ç')    where observacao    like '%€%';
update bordero         set nota_fiscal   = replace(nota_fiscal,'€','Ç')   where nota_fiscal   like '%€%';
update titulo          set numero_doc    = replace(numero_doc,'€','Ç')    where numero_doc    like '%€%';
update restricao       set descricao     = replace(descricao,'€','Ç')     where descricao     like '%€%';
update tipo_documento  set descricao     = replace(descricao,'€','Ç')     where descricao     like '%€%';
update empresa         set nome_fantasia = replace(nome_fantasia,'€','Ç') where nome_fantasia like '%€%';
