-- Alinha os contadores do Bradesco com a ÚLTIMA remessa gerada pela Cuper
-- (arquivo CB071201.REM, 07/12/26), para o sistema novo começar a emitir boletos
-- sem colidir com a Cuper — a conta e a carteira (09) são compartilhadas.
--   Última remessa Cuper .... sequencial 9004304  -> próxima aqui: 9004305
--   Maior nosso número usado . 13624991169        -> próximo aqui: 13624991170
-- greatest() garante que o contador nunca anda para trás, caso já esteja mais alto.
update banco_config
   set nosso_numero_seq = greatest(nosso_numero_seq, 13624991169),
       remessa_seq      = greatest(remessa_seq, 9004304),
       atualizado_em    = now()
 where empresa_id = 1 and banco = '237';
