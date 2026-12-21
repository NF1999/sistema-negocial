-- Cheques pela foto (pedido do Leo, 21/12/2026): cada cheque conferido no Geraldo fica registrado,
-- com o emitente (sacado), os dados do cheque e o resultado da consulta na Serasa, se pedida.
create table if not exists cheque_consulta (
  id           bigserial primary key,
  pessoa_id    bigint not null references pessoa(id),
  banco        text,
  agencia      text,
  conta        text,
  numero       text,
  cmc7         text,
  valor        numeric(14,2),
  bom_para     date,
  praca        text,
  lido_por     text,            -- 'ia', 'ocr' ou 'manual'
  consultado   boolean not null default false,
  situacao     text,            -- 'alerta', 'ok', 'conferir' (consulta de cheque na Serasa) ou null
  resultado    jsonb,
  link_pdf     text,
  link_foto    text,
  criado_por   text,
  criado_em    timestamptz not null default now()
);
create index if not exists ix_cheque_consulta_pessoa on cheque_consulta (pessoa_id, criado_em desc);
create index if not exists ix_cheque_consulta_cmc7 on cheque_consulta (cmc7);

-- Leitura de foto de cheque pela IA também fica no registro de uso/custo da IA, separada da pesquisa.
alter table credito_ia alter column pessoa_id drop not null;
alter table credito_ia add column if not exists tipo text not null default 'pesquisa';
