-- Usuários do sistema e níveis de acesso (login real).
-- nivel: 'diretoria' (acesso total, sócios) | 'cedente' (restrito, portal do cedente).
-- Senha: 8 dígitos numéricos, guardada como hash scrypt (nunca em texto).
-- trocar_senha = true obriga a troca no 1º acesso.
create table if not exists usuario (
  id           serial primary key,
  login        text unique not null,
  nome         text not null,
  nivel        text not null default 'diretoria',
  senha_hash   text,
  senha_salt   text,
  trocar_senha boolean not null default true,
  cedente_id   integer references pessoa(id),
  ativo        boolean not null default true,
  ultimo_acesso timestamptz,
  criado_em    timestamptz not null default now()
);
create index if not exists ix_usuario_login on usuario (lower(login));

-- Configuração do app (segredo do token etc.), fora do repositório.
create table if not exists app_config (
  chave text primary key,
  valor text not null
);
