-- Alínea de devolução de cheque (pedido do Leo, 11/12/2026). Ao estornar a baixa de um cheque, o
-- sistema pede a alínea (opcional). Com alínea, o título passa para a situação de cobrança indicada
-- aqui (hoje sempre "Cheque devolvido") e guarda a alínea e o motivo curto para consulta.
-- Sem alínea, nada muda no status do título.
-- Lista: motivos de devolução de cheques do Banco Central (Res. CMN 1.631 / Circ. BCB 3.535 e
-- atualizações), conferida com a tabela da Cuper (TIPO_DOCUMENTO_STATUS, código alternativo = alínea).
create table if not exists alinea_cheque (
  codigo    integer primary key,           -- nº da alínea (11, 12, 13...)
  status    text not null,                 -- motivo curto que aparece no título (ex.: "Conta encerrada")
  descricao text not null,                 -- texto do Banco Central
  situacao_cobranca text not null default 'Cheque devolvido', -- nome em situacao_cobranca
  ordem     integer not null default 0,
  ativo     boolean not null default true
);

insert into alinea_cheque (codigo, status, descricao, ordem) values
  (11, 'Sem fundos (1ª apresentação)', 'Cheque sem fundos – 1ª apresentação', 11),
  (12, 'Sem fundos (2ª apresentação)', 'Cheque sem fundos – 2ª apresentação', 12),
  (13, 'Conta encerrada', 'Conta encerrada', 13),
  (14, 'Prática espúria', 'Prática espúria', 14),
  (20, 'Folha cancelada', 'Folha de cheque cancelada por solicitação do correntista', 20),
  (21, 'Cheque sustado', 'Contraordem (revogação) ou oposição (sustação) ao pagamento pelo emitente ou portador', 21),
  (22, 'Assinatura divergente', 'Divergência ou insuficiência de assinatura', 22),
  (23, 'Órgão público em desacordo', 'Cheque de entidade ou órgão da administração pública em desacordo com as exigências', 23),
  (24, 'Bloqueio judicial', 'Bloqueio judicial ou determinação do Banco Central', 24),
  (25, 'Talonário cancelado', 'Cancelamento de talonário pelo banco sacado', 25),
  (26, 'Inoperância de transporte', 'Inoperância temporária de transporte', 26),
  (27, 'Feriado municipal', 'Feriado municipal não previsto', 27),
  (28, 'Sustado por furto ou roubo', 'Contraordem ou oposição ao pagamento motivada por furto ou roubo', 28),
  (29, 'Talonário não confirmado', 'Falta de confirmação do recebimento do talonário pelo correntista', 29),
  (30, 'Furto ou roubo de cheque', 'Furto ou roubo de cheque (malote)', 30),
  (31, 'Erro de preenchimento', 'Erro formal (sem data, mês em número, sem assinatura ou sem valor por extenso)', 31),
  (32, 'Carimbo de compensação', 'Ausência ou irregularidade na aplicação do carimbo de compensação', 32),
  (33, 'Divergência de endosso', 'Divergência de endosso', 33),
  (34, 'Banco não indicado no cruzamento', 'Cheque apresentado por banco que não o indicado no cruzamento em preto, sem endosso-mandato', 34),
  (35, 'Cheque fraudado', 'Cheque fraudado, emitido sem controle do banco, com adulteração da praça ou rasura', 35),
  (37, 'Registro inconsistente', 'Registro inconsistente', 37),
  (38, 'Assinatura digital inválida', 'Assinatura digital ausente ou inválida', 38),
  (39, 'Imagem fora do padrão', 'Imagem fora do padrão', 39),
  (40, 'Moeda inválida', 'Moeda inválida', 40),
  (41, 'Banco errado', 'Cheque apresentado a banco que não o sacado', 41),
  (42, 'Não compensável', 'Cheque não compensável na sessão ou sistema de compensação em que foi apresentado', 42),
  (43, 'Motivo anterior persiste', 'Cheque devolvido antes pelos motivos 21, 22, 23, 24, 31 ou 34, sem reapresentação porque o motivo persiste', 43),
  (44, 'Cheque prescrito', 'Cheque prescrito', 44),
  (45, 'Entidade obrigada a ordem bancária', 'Cheque de entidade obrigada a movimentar recursos do Tesouro por ordem bancária', 45),
  (48, 'Sem nominal (acima de R$ 100)', 'Cheque acima de R$ 100,00 emitido sem identificação do beneficiário', 48),
  (49, 'Remessa nula', 'Remessa nula: reapresentação de cheque devolvido antes pelos motivos 12, 13, 14, 20, 25, 28, 30, 35, 43, 44 ou 45', 49),
  (60, 'Instrumento inadequado', 'Instrumento inadequado para a finalidade', 60),
  (61, 'Papel não compensável', 'Papel não compensável', 61),
  (64, 'Arquivo não processado', 'Arquivo lógico não processado ou processado parcialmente', 64),
  (70, 'Sustação provisória', 'Sustação ou revogação provisória', 70),
  (71, 'Inadimplemento da cooperativa', 'Inadimplemento contratual da cooperativa de crédito no acordo de compensação', 71),
  (72, 'Contrato de compensação encerrado', 'Contrato de compensação encerrado', 72)
on conflict (codigo) do nothing;

-- última devolução do título (para consulta rápida)
alter table titulo add column if not exists alinea_devolucao integer;
alter table titulo add column if not exists dt_devolucao date;

-- histórico: um cheque pode voltar mais de uma vez (ex.: 11 e depois 12)
create table if not exists cheque_devolucao (
  id         serial primary key,
  titulo_id  bigint not null references titulo(id),
  alinea     integer not null,
  status     text,
  situacao_cobranca_ant integer,          -- para saber de onde veio
  dt_devolucao date not null default current_date,
  registrado_por text,
  criado_em  timestamptz not null default now()
);
create index if not exists ix_cheque_devolucao_titulo on cheque_devolucao (titulo_id);
