-- Cadastros já gravados em MAIÚSCULAS (pedido do Leo, 03/12/2026): nomes, endereços, cidades etc.
-- E-mail, chave PIX, site e observações NÃO mudam. translate() cobre os acentos mesmo se o banco estiver em locale C.
update pessoa set
       nome = translate(upper(nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       nome_fantasia = translate(upper(nome_fantasia),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       endereco = translate(upper(endereco),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       cidade = translate(upper(cidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       uf = translate(upper(uf),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       socio_responsavel = translate(upper(socio_responsavel),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       resp_financeiro_nome = translate(upper(resp_financeiro_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       fiador_nome = translate(upper(fiador_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       banco_nome = translate(upper(banco_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       profissao = translate(upper(profissao),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       estado_civil = translate(upper(estado_civil),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       naturalidade = translate(upper(naturalidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       nacionalidade = translate(upper(nacionalidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ'),
       rg = translate(upper(rg),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ')
 where nome is distinct from translate(upper(nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or nome_fantasia is distinct from translate(upper(nome_fantasia),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or endereco is distinct from translate(upper(endereco),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or cidade is distinct from translate(upper(cidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or uf is distinct from translate(upper(uf),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or socio_responsavel is distinct from translate(upper(socio_responsavel),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or resp_financeiro_nome is distinct from translate(upper(resp_financeiro_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or fiador_nome is distinct from translate(upper(fiador_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or banco_nome is distinct from translate(upper(banco_nome),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or profissao is distinct from translate(upper(profissao),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or estado_civil is distinct from translate(upper(estado_civil),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or naturalidade is distinct from translate(upper(naturalidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or nacionalidade is distinct from translate(upper(nacionalidade),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ') or rg is distinct from translate(upper(rg),'áàâãäéèêëíìîïóòôõöúùûüçñ','ÁÀÂÃÄÉÈÊËÍÌÎÏÓÒÔÕÖÚÙÛÜÇÑ');
