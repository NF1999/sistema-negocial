-- O teste gerou a remessa 9004305 (CB081205.REM) com 1 boleto (LR FITNESS, nosso 13624991170)
-- no formato ANTIGO, sem o sacador/avalista (cedente) nem o registro de mensagem. Vamos regerar
-- com o formato novo. Aqui devolvo esse boleto para a lista de remessa SEM anular (mantém o
-- nosso número 170, que é válido, acima de 169), apago o registro 9004305 e volto o contador
-- para 9004304 (próxima = 9004305 de novo). Idempotente.

-- devolve à lista de remessa os títulos dessa remessa (mantém o nosso número)
update titulo
   set cobranca_remessa = false
 where id in (select unnest(titulo_ids) from cnab_remessa r
                join banco_config c on c.id = r.banco_config_id
               where r.sequencia = 9004305 and c.empresa_id = 1 and c.banco = '237');

update banco_config
   set remessa_seq = 9004304, atualizado_em = now()
 where empresa_id = 1 and banco = '237' and remessa_seq = 9004305;

delete from cnab_remessa
 where sequencia = 9004305
   and banco_config_id in (select id from banco_config where empresa_id = 1 and banco = '237');
