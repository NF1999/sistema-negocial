-- Colaboradores do rail direito (Betina, Geraldo, Ubaldo): nome, função e foto editáveis,
-- gravados no servidor para valer em qualquer computador (pedido do Leo, 11/12/2026).
-- Campo vazio = usa o padrão do sistema (nome/função/desenho originais).
create table if not exists colaborador (
  id text primary key,
  nome text,
  funcao text,
  foto text,
  atualizado_em timestamptz not null default now()
);
