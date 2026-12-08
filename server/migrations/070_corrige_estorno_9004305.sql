-- Conserta o estorno da remessa 9004305. A migração 069 apagou o registro da remessa
-- e voltou o contador, mas NÃO devolveu os 34 títulos para emissão (ficaram com
-- cobranca_remessa=true e nosso número preenchido -> sumiram de "sem boleto" E da remessa).
-- Aqui devolvo os 34 pelo nosso número que eles têm (lido do arquivo CB081205.REM):
-- 13624991124 a 13624991157. Nenhum outro título do sistema usa número nessa faixa
-- (os novos começam em 13624991170), então o intervalo pega exatamente esses 34.
-- Idempotente: também garante o contador em 9004304 e remove sobras da remessa 9004305.

update titulo
   set cobranca_remessa      = false,
       remessa_dispensada    = false,
       remessa_dispensada_em = null,
       nosso_numero          = null,
       banco_id              = null,
       agencia_id            = null,
       boleto_emitido_em     = null
 where nosso_numero between '13624991124' and '13624991157';

update banco_config
   set remessa_seq = 9004304, atualizado_em = now()
 where empresa_id = 1 and banco = '237' and remessa_seq = 9004305;

delete from cnab_remessa
 where sequencia = 9004305
   and banco_config_id in (select id from banco_config where empresa_id = 1 and banco = '237');
