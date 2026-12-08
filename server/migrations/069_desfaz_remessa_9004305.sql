-- Desfaz a remessa 9004305 (arquivo CB081205.REM, 08/12/26) que foi gerada por engano:
-- varreu 34 boletos de teste emitidos ANTES do alinhamento com a Cuper. O nosso número
-- deles (13624991124 a 13624991157) está na faixa que a Cuper já usou (<=13624991169),
-- então não podem ir ao banco. O arquivo NÃO foi enviado ao Bradesco.
-- Ação: devolve os 34 títulos para "a emitir" (limpa nosso número, como no anular),
-- volta o contador da remessa para 9004304 (próxima = 9004305, ainda livre) e apaga o
-- registro da remessa 9004305. Escopo: só a conta Bradesco da Negocial (empresa 1, banco 237).

-- 1) devolve os títulos dessa remessa para emissão (zera nosso número, igual ao anular)
update titulo
   set cobranca_remessa    = false,
       remessa_dispensada  = false,
       remessa_dispensada_em = null,
       nosso_numero        = null,
       banco_id            = null,
       agencia_id          = null,
       boleto_emitido_em   = null
 where id = any( (select titulo_ids from cnab_remessa r
                   join banco_config c on c.id = r.banco_config_id
                  where r.sequencia = 9004305 and c.empresa_id = 1 and c.banco = '237'
                  limit 1) );

-- 2) volta o sequencial de remessa para 9004304 (só se ainda estiver em 9004305)
update banco_config
   set remessa_seq = 9004304, atualizado_em = now()
 where empresa_id = 1 and banco = '237' and remessa_seq = 9004305;

-- 3) apaga o registro da remessa 9004305 (não foi enviada)
delete from cnab_remessa
 where sequencia = 9004305
   and banco_config_id = (select id from banco_config where empresa_id = 1 and banco = '237');
