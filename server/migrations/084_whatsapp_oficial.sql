-- WhatsApp oficial (22/12/2026): número da Negocial ligado direto na Cloud API da Meta.
-- O número sai do aplicativo do celular; as conversas passam a ficar nestas tabelas.
create table if not exists whatsapp_contato (
  id              bigserial primary key,
  chave           text unique,          -- telefone só com dígitos, SEM o 9º dígito (a Meta às vezes devolve sem ele)
  fone            text,                 -- telefone para envio, com 55 + DDD
  usuario_meta    text unique,          -- identificador da Meta, para quem esconde o número (BSUID)
  nome_perfil     text,
  pessoa_id       bigint references pessoa(id) on delete set null,
  autorizado_em   timestamptz,          -- cliente autorizou receber mensagens (exigência da Meta)
  autorizado_por  text,                 -- usuário do sistema que confirmou a autorização
  saiu_em         timestamptz,          -- pediu para não receber mais
  ultima_entrada  timestamptz,          -- última mensagem DO cliente (abre 24 h de resposta livre)
  ultima_msg_em   timestamptz,
  nao_lidas       int not null default 0,
  criado_em       timestamptz not null default now()
);
create index if not exists ix_whatsapp_contato_ultima on whatsapp_contato (ultima_msg_em desc nulls last);

create table if not exists whatsapp_mensagem (
  id            bigserial primary key,
  contato_id    bigint not null references whatsapp_contato(id) on delete cascade,
  entrada       boolean not null,       -- true = do cliente; false = da Negocial
  wamid         text unique,            -- identificador da mensagem na Meta
  tipo          text not null default 'text',
  texto         text,
  modelo        text,
  arquivo_nome  text,
  arquivo_mime  text,
  midia_id      text,
  -- enviando, aceito, enviado, entregue, lido, falhou, incerto (sem resposta da Meta); nulo nas recebidas
  situacao      text,
  erro          text,
  bordero_id    bigint references bordero(id) on delete set null,
  criado_por    text,
  criado_em     timestamptz not null default now(),
  entregue_em   timestamptz,
  lido_em       timestamptz
);
create index if not exists ix_whatsapp_mensagem_contato on whatsapp_mensagem (contato_id, id desc);

-- bytes à parte, para listar conversas sem carregar arquivos
create table if not exists whatsapp_arquivo (
  mensagem_id   bigint primary key references whatsapp_mensagem(id) on delete cascade,
  conteudo      bytea not null
);

-- o histórico do aviso de cessão e do borderô mostra a situação real do envio
alter table aviso_cessao add column if not exists whatsapp_msg_id bigint references whatsapp_mensagem(id) on delete set null;
alter table bordero_envio_cedente add column if not exists whatsapp_msg_id bigint references whatsapp_mensagem(id) on delete set null;
