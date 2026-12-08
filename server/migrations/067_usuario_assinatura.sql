-- Assinatura de e-mail por usuário (pedido do Leo, 07/12/2026): a mesma do Thunderbird, colada no fim
-- dos e-mails que o sistema envia pelo servidor. HTML com imagens embutidas (data:), que viram anexos inline (cid).
alter table usuario add column if not exists assinatura_html text;
