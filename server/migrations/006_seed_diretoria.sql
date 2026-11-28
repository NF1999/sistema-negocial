-- Garante os sócios como Diretoria com a senha temporária 10203040 (troca no 1º acesso).
-- A semente do boot (semeiaUsuarios) às vezes não gravou no Render; esta migração é
-- determinística: cria ou reseta os dois usuários. Hash scrypt(10203040, salt) — mesmos
-- parâmetros do server/auth.js. Senha temporária, trocada no 1º acesso; não é segredo.
insert into usuario (login, nome, nivel, senha_hash, senha_salt, trocar_senha, ativo)
values
  ('Leonardo Lemos', 'Leonardo Lemos', 'diretoria',
   '2793a444ad9e9b512a436d16d96641f1a0944ffd0c4be424a6a909bdc1bb765b',
   'fe7308ba170c1854717e0e3627a1c85b', true, true),
  ('Ricardo Lemos', 'Ricardo Lemos', 'diretoria',
   '2793a444ad9e9b512a436d16d96641f1a0944ffd0c4be424a6a909bdc1bb765b',
   'fe7308ba170c1854717e0e3627a1c85b', true, true)
on conflict (login) do update set
  nome = excluded.nome,
  nivel = 'diretoria',
  senha_hash = excluded.senha_hash,
  senha_salt = excluded.senha_salt,
  trocar_senha = true,
  ativo = true;
