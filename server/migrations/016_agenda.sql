-- Agenda: tags coloridas + itens (Pagamento/Evento) com recorrência e regra de fim de semana
create table if not exists agenda_tag (
  id serial primary key,
  nome text not null,
  cor text not null default '#F5C518',
  escopo char(1) not null default 'E',   -- E=empresa, P=pessoal
  ativo boolean not null default true,
  dt_criacao timestamptz not null default now()
);

create table if not exists agenda_item (
  id serial primary key,
  tipo char(1) not null default 'E',     -- P=pagamento (ticável), E=evento
  assunto text not null,
  dt_base date not null,                 -- data da 1ª ocorrência
  hora text,                             -- "HH:MM" opcional
  recorrencia varchar(4) not null default 'N', -- N, D(iário), S(emanal), DEC(endial), M(ensal), A(nual)
  fim_semana char(1),                    -- A=antecipar, P=prorrogar, null=manter
  tag_id integer references agenda_tag(id),
  anexo text,                            -- link do arquivo no Drive (quando houver)
  empresa_id integer,                    -- null = pessoal/sem empresa
  criado_por text,
  ativo boolean not null default true,
  dt_criacao timestamptz not null default now()
);
create index if not exists idx_agenda_item_dt on agenda_item(dt_base);

-- marca uma OCORRÊNCIA específica de um item recorrente como concluída (ticada)
create table if not exists agenda_concluido (
  item_id integer not null references agenda_item(id) on delete cascade,
  dt_ocorrencia date not null,
  concluido_em timestamptz not null default now(),
  primary key (item_id, dt_ocorrencia)
);

-- tags padrão (só na primeira vez)
insert into agenda_tag (nome, cor, escopo)
select v.nome, v.cor, v.escopo from (values
  ('Vencimentos', '#F5C518', 'E'),
  ('Bancos',      '#4f9dde', 'E'),
  ('Reuniões',    '#5ec98b', 'E'),
  ('Cobrança',    '#e07a5f', 'E'),
  ('Pessoal',     '#b084e0', 'P')
) as v(nome, cor, escopo)
where not exists (select 1 from agenda_tag);
