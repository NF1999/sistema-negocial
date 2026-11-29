-- Aviso de cessão aos sacados (pedido de aceite): log de envios + modelo de texto editável
create table if not exists aviso_cessao (
  id serial primary key,
  bordero_id bigint not null,
  sacado_id bigint not null,
  titulo_ids bigint[] not null default '{}',
  canal text,                 -- 'email', 'whatsapp' ou 'ambos'
  texto text,
  criado_por text,
  dt_envio timestamptz not null default now()
);
create index if not exists idx_aviso_bordero on aviso_cessao(bordero_id);

-- modelo da carta de aviso (baseado no texto oficial do Leo, revisado; editável na tela)
insert into app_config (chave, valor)
select 'aviso_cessao_modelo', $txt$Salvador, {data}

À
{sacado}
{endereco_sacado}
A/C Setor Financeiro

Prezados Senhores,

Pela presente, comunicamos a Vossas Senhorias que os direitos creditórios relativos ao(s) título(s) abaixo relacionado(s) foram adquiridos por nossa empresa:

{titulos}

Nos respectivos vencimentos, o pagamento deverá ser efetuado na rede bancária, conforme boleto de cobrança, ou em nosso escritório, no endereço ao final indicado.

O envio deste aviso pressupõe que os serviços prestados ou as vendas realizadas foram integralmente cumpridos. Qualquer objeção quanto às vendas ou aos serviços relacionados aos títulos acima deverá nos ser comunicada imediatamente.

A ausência de resposta não altera a validade desta comunicação, considerando-se Vossas Senhorias cientificadas, para todos os fins, da cessão dos títulos acima.

Permanecemos à inteira disposição para quaisquer esclarecimentos.

EMPRESA CEDENTE: {cedente}
CNPJ: {cedente_cnpj}

Aguardamos a confirmação de recebimento.
Atenciosamente,$txt$
where not exists (select 1 from app_config where chave = 'aviso_cessao_modelo');
