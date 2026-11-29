-- Avisos de pendências do cliente (COBRANÇA): log de avisos enviados + modelo da mensagem.
create table if not exists pendencia_aviso_envio (
  id serial primary key,
  cedente_id bigint not null,
  pendencia_ids bigint[] not null default '{}',
  canal text not null default 'ambos',
  texto text,
  criado_por text,
  dt_envio timestamptz not null default now()
);
create index if not exists idx_pend_aviso_cedente on pendencia_aviso_envio(cedente_id);

insert into app_config(chave, valor)
select 'pendencias_aviso_modelo',
'{data}

Prezado(a) {cedente},

Identificamos as seguintes pendências em aberto junto à {empresa}:

{pendencias}

Total: R$ {total}

Pedimos a gentileza de regularizar. {pix}

Atenciosamente,
{empresa}'
where not exists (select 1 from app_config where chave='pendencias_aviso_modelo');
