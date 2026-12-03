-- Carta padrão de cobrança de vencidos: incluir nome e CNPJ do cedente (pedido do Leo 03/12).
-- Só substitui se o modelo ainda for exatamente o texto original (migração 019); se o Leo
-- já tiver editado o modelo, não mexe.
update app_config
   set valor = $novo$Prezado(a) {sacado},

Consta em nossa carteira, cedido(s) por {cedente} (CNPJ/CPF {cedente_cnpj}), o(s) seguinte(s) título(s) vencido(s) e ainda em aberto:

{titulos}

Total em aberto: R$ {total}

Pedimos a gentileza de regularizar o pagamento o quanto antes. Para combinar a quitação ou esclarecer qualquer dúvida, estamos à disposição.

Atenciosamente,
{empresa}
{pix}$novo$
 where chave = 'cobranca_vencidos_modelo'
   and valor = $velho$Prezado(a) {sacado},

Consta em nossa carteira o(s) seguinte(s) título(s) vencido(s) e ainda em aberto:

{titulos}

Total em aberto: R$ {total}

Pedimos a gentileza de regularizar o pagamento o quanto antes. Para combinar a quitação ou esclarecer qualquer dúvida, estamos à disposição.

Atenciosamente,
{empresa}
{pix}$velho$;
