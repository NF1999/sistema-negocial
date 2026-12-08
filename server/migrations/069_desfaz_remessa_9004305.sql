-- Desfaz a remessa 9004305 (arquivo CB081205.REM, 08/12/26), gerada por engano com 34
-- boletos de teste cujo nosso número (13624991124 a 13624991157) cai na faixa que a Cuper
-- já usou (<=13624991169). O arquivo NÃO foi enviado ao banco. Devolve os 34 para emissão.
--
-- OBS: a 1ª versão desta migração usava `id = any((select titulo_ids ...))`, que o Postgres
-- lê como subconsulta e tentava comparar bigint = bigint[] -> erro. Como index.js engole o
-- erro de migração e sobe o app mesmo assim, ela falhava em silêncio e NÃO aplicava (e ainda
-- travava as migrações seguintes). Reescrita para ancorar pelo nosso número (valor único
-- conhecido do arquivo), sem subconsulta que possa quebrar.

-- 1) devolve os 34 títulos para "a emitir" (zera nosso número, igual ao anular)
update titulo
   set cobranca_remessa      = false,
       remessa_dispensada    = false,
       remessa_dispensada_em = null,
       nosso_numero          = null,
       banco_id              = null,
       agencia_id            = null,
       boleto_emitido_em     = null
 where nosso_numero between '13624991124' and '13624991157';

-- 2) volta o sequencial de remessa para 9004304 (próxima = 9004305, ainda livre)
update banco_config
   set remessa_seq = 9004304, atualizado_em = now()
 where empresa_id = 1 and banco = '237' and remessa_seq = 9004305;

-- 3) apaga o registro da remessa 9004305 (não foi enviada)
delete from cnab_remessa
 where sequencia = 9004305
   and banco_config_id in (select id from banco_config where empresa_id = 1 and banco = '237');
