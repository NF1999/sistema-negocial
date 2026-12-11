-- Conciliação por períodos dentro do mês (ex.: 01-10/12, depois 11-31/12) e com
-- mais de um extrato (Bradesco + Itaú). A numeração das fichas continua no mês.
alter table conciliacao add column if not exists extratos jsonb;      -- [{nome, banco, b64}] guardados p/ arquivar no Drive
alter table conciliacao add column if not exists seq_inicial integer not null default 0;
-- planilha importada vale até o fim do mês dela
update conciliacao set ate = (to_date(mes_ref || '-01', 'YYYY-MM-DD') + interval '1 month - 1 day')::date
 where status = 'importada' and ate is null;
