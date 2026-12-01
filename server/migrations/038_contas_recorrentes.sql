-- Contas recorrentes (lista editável em UTILITÁRIOS > Agenda) + valor no lançamento da agenda.
-- A Betina usa esta lista para preencher o ano inteiro de pagamentos.

-- valor opcional em cada lançamento da agenda (Ubaldo edita quando gera a guia)
alter table agenda_item add column if not exists valor numeric(14,2);
-- referência à conta de origem (quando o lançamento veio do preenchimento anual)
alter table agenda_item add column if not exists conta_id integer;

create table if not exists conta_recorrente (
  id serial primary key,
  nome text not null,
  regra varchar(16) not null default 'dia',   -- 'dia' (dia fixo), 'ultimo_util' (último dia útil), 'iof' (decendial IOF)
  dia integer,                                 -- dia do mês quando regra='dia' (1..31)
  pessoal boolean not null default false,      -- true = pagamento pessoal de Joel (tag vermelha)
  valor_padrao numeric(14,2),
  ativo boolean not null default true,
  ordem integer not null default 0,
  dt_criacao timestamptz not null default now()
);

-- tags usadas pelo preenchimento (idempotente)
insert into agenda_tag (nome, cor, escopo)
select 'Pagamentos', '#5aa0e6', 'E' where not exists (select 1 from agenda_tag where nome='Pagamentos');
insert into agenda_tag (nome, cor, escopo)
select 'Joel (pessoal)', '#e0556a', 'P' where not exists (select 1 from agenda_tag where nome='Joel (pessoal)');

-- lista inicial de contas (só na primeira vez)
insert into conta_recorrente (nome, regra, dia, pessoal, ordem)
select v.nome, v.regra, v.dia, v.pessoal, v.ordem from (values
  ('IOF',                                         'iof',         null::int, false, 1),
  ('IRPJ',                                        'ultimo_util', null,      false, 2),
  ('CSLL',                                        'ultimo_util', null,      false, 3),
  ('COFINS',                                      'dia',         25,        false, 4),
  ('PIS',                                         'dia',         25,        false, 5),
  ('Condomínio CEI – Centro Empresarial Iguatemi','dia',         5,         false, 6),
  ('Sistema Cuper',                               'dia',         2,         false, 7),
  ('Plano de Saúde Sul América',                  'dia',         2,         false, 8),
  ('ISS',                                         'dia',         5,         false, 9),
  ('Internet Use Telecom',                        'dia',         5,         false, 10),
  ('Condomínio Canto do Sol – lote 11',           'dia',         5,         true,  11),
  ('Condomínio Canto do Sol – lote 12',           'dia',         5,         true,  12),
  ('Coelba – terreno Feira de Santana',           'dia',         6,         true,  13),
  ('Condomínio Maria Carmem Vilas Boas',          'dia',         10,        false, 14),
  ('Condomínio Serra do Aporá',                   'dia',         10,        true,  15),
  ('IPTU Canto do Sol – lote 12',                 'dia',         10,        true,  16),
  ('IPTU Canto do Sol – lote 11',                 'dia',         10,        true,  17),
  ('IPTU Serra do Aporá',                         'dia',         10,        true,  18),
  ('Global SPC – Consultas Serasa',               'dia',         15,        false, 19),
  ('Internet condomínio Canto do Sol',            'dia',         15,        true,  20),
  ('Embasa – condomínio Canto do Sol',            'dia',         18,        true,  21),
  ('Coelba – CEI Centro Empresarial Iguatemi',    'dia',         20,        false, 22),
  ('GPS',                                         'dia',         20,        false, 23),
  ('E-Social',                                    'dia',         20,        true,  24),
  ('Serasa Sisconvem',                            'dia',         20,        false, 25),
  ('Serviços Contábeis – Ulisses Morais Caldas',  'dia',         25,        false, 26),
  ('Plano Unimed',                                'dia',         30,        false, 27),
  ('Salário Felipe (conta de Maria)',             'dia',         30,        false, 28)
) as v(nome, regra, dia, pessoal, ordem)
where not exists (select 1 from conta_recorrente);
