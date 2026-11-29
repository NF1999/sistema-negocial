-- Cobrança de vencidos: log de envios (quem/quando/canal/títulos) + modelo de mensagem editável
create table if not exists cobranca_envio (
  id serial primary key,
  sacado_id bigint not null,
  titulo_ids bigint[] not null default '{}',
  canal text,                 -- 'email', 'whatsapp' ou 'ambos'
  texto text,
  criado_por text,
  dt_envio timestamptz not null default now()
);
create index if not exists idx_cobranca_sacado on cobranca_envio(sacado_id);
create index if not exists idx_cobranca_dt on cobranca_envio(dt_envio);

-- modelo da mensagem de cobrança (editável na tela; placeholders preenchidos sozinhos)
insert into app_config (chave, valor)
select 'cobranca_vencidos_modelo', $txt$Prezado(a) {sacado},

Consta em nossa carteira o(s) seguinte(s) título(s) vencido(s) e ainda em aberto:

{titulos}

Total em aberto: R$ {total}

Pedimos a gentileza de regularizar o pagamento o quanto antes. Para combinar a quitação ou esclarecer qualquer dúvida, estamos à disposição.

Atenciosamente,
{empresa}
{pix}$txt$
where not exists (select 1 from app_config where chave = 'cobranca_vencidos_modelo');
