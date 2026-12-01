-- Baixa parcial: histórico de pagamentos por título.
-- Cada linha é um recebimento (parcial ou total). O título guarda o acumulado
-- em valor_baixa e o que falta em saldo_devedor.
create table if not exists baixa_titulo (
  id bigserial primary key,
  titulo_id bigint not null references titulo(id) on delete cascade,
  dt_baixa date not null,
  valor numeric not null default 0,       -- valor recebido neste pagamento (inclui juros/multa)
  juros numeric not null default 0,
  multa numeric not null default 0,
  principal numeric not null default 0,   -- parte que abateu o saldo do título
  pagante text,                           -- 'sacado' | 'cedente'
  tipo text not null default 'parcial',   -- 'parcial' | 'total'
  origem text default 'baixa',            -- 'baixa' | 'recompra'
  criado_por text,
  criado_em timestamptz default now(),
  estornado boolean not null default false,
  estornado_em timestamptz,
  estornado_por text
);
create index if not exists ix_baixa_titulo_titulo on baixa_titulo(titulo_id) where estornado = false;

-- títulos já baixados antes desta tabela: cria o registro de baixa histórico (total),
-- para que o histórico e os comprovantes continuem funcionando.
insert into baixa_titulo (titulo_id, dt_baixa, valor, juros, multa, principal, pagante, tipo, origem, criado_por)
select t.id, coalesce(t.dt_baixa, current_date),
       coalesce(t.valor_baixa, t.valor_titulo),
       coalesce(t.juros_boleto,0), coalesce(t.multa_boleto,0),
       coalesce(t.valor_titulo,0),
       coalesce(t.baixa_pagante,'sacado'),
       case when t.recompra_bordero_id is not null then 'total' else 'total' end,
       case when t.recompra_bordero_id is not null then 'recompra' else 'baixa' end,
       'migração'
  from titulo t
 where t.situacao = 'B'
   and not exists (select 1 from baixa_titulo b where b.titulo_id = t.id);

-- lembra a situação (N/P) antes de uma baixa total, para o estorno restaurar
alter table titulo add column if not exists sit_ant_baixa char(1);

-- garante saldo_devedor coerente para títulos em aberto (ainda sem baixa)
update titulo set saldo_devedor = valor_titulo
 where situacao in ('N','P') and saldo_devedor is null;
