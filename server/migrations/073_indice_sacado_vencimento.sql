-- Busca por sacado escolhido na lista (Consulta, Baixa, Prorrogação) demorava (Leo, 09/12/2026):
-- com "order by vencimento limit 300" o Postgres preferia percorrer TODOS os títulos pelo índice
-- de vencimento e filtrar o sacado depois. Com estes índices ele pega direto os títulos do sacado
-- já na ordem do vencimento.
create index if not exists ix_titulo_sacado_venc on titulo (sacado_id, dt_vencimento, id);
create index if not exists ix_titulo_sacado_venc_aberto on titulo (sacado_id, dt_vencimento, id) where situacao in ('N','P');
analyze titulo;
