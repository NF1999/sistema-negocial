-- Configuração bancária para emissão de boletos e CNAB (por empresa/banco).
create table if not exists banco_config (
  id serial primary key,
  empresa_id integer not null,
  banco varchar(3) not null,              -- 237 Bradesco
  nome_banco text,
  agencia varchar(6) not null,
  agencia_dv varchar(2),
  conta varchar(12) not null,
  conta_dv varchar(2),
  cedente varchar(20),                    -- nº cedente
  convenio varchar(20),
  carteira varchar(3) not null,           -- 09
  especie varchar(4) default 'DM',        -- DM = duplicata mercantil
  tipo_inscricao varchar(2) default 'J',  -- J pessoa jurídica
  juros_mes numeric(6,2) default 0,       -- % a.m.
  multa_pct numeric(6,2) default 0,       -- %
  tolerancia_dias integer default 0,
  local_pagamento text,
  mensagem1 text, mensagem2 text, mensagem3 text, mensagem4 text,
  nosso_numero_seq bigint not null default 0,  -- último nosso número usado
  remessa_seq integer not null default 0,      -- último sequencial de arquivo de remessa
  ativo boolean not null default true,
  atualizado_em timestamptz not null default now(),
  unique (empresa_id, banco)
);

-- Semeia a conta Bradesco da Negocial (dados da tela da Cuper, 29/11)
insert into banco_config
 (empresa_id, banco, nome_banco, agencia, agencia_dv, conta, conta_dv, cedente, convenio, carteira,
  especie, tipo_inscricao, juros_mes, multa_pct, tolerancia_dias, local_pagamento, mensagem1,
  nosso_numero_seq, remessa_seq)
select 1, '237', 'BRADESCO', '3593', '9', '40711', '9', '4315358', '4315358', '09',
       'DM', 'J', 10.00, 0.00, 0, 'ATÉ O VENCIMENTO EM TODA REDE BANCÁRIA',
       'APÓS VENCIMENTO COBRAR JUROS DE 10% AO MÊS.',
       13624991123, 9004298
where not exists (select 1 from banco_config where empresa_id=1 and banco='237');
