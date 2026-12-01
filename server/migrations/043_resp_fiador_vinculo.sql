-- Responsável financeiro e fiador agora apontam para uma pessoa cadastrada
-- (vínculo por busca), em vez de texto solto. Os dados do contrato são puxados
-- do cadastro vinculado. As colunas de texto (040/041) ficam só como legado.
alter table pessoa add column if not exists resp_financeiro_id bigint;
alter table pessoa add column if not exists fiador_id          bigint;
