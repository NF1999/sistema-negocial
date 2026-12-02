'use strict';
// Consulta automática à Serasa pelo robô (decisão do Leo, 02/12/2026: entrar no site com o login dele).
// O login fica SÓ no Render (SERASA_USUARIO / SERASA_SENHA), cadastrado pelo próprio Leo — nunca no código nem no chat.
// O passo a passo do site (telas, campos, onde sai o resultado) ainda não foi mapeado: até lá, consultar()
// devolve { ok:false } com o motivo, e a análise segue com os dados digitados ou o PDF anexado.

function temLogin() { return !!(process.env.SERASA_USUARIO && process.env.SERASA_SENHA); }

function status() {
  if (!temLogin()) return { pronto: false, motivo: 'O login da Serasa ainda não foi cadastrado no Render (SERASA_USUARIO e SERASA_SENHA).' };
  return { pronto: false, motivo: 'O login da Serasa está no Render, mas o robô ainda está sendo montado (falta mapear as telas do site).' };
}

// doc = CNPJ/CPF. Retorna { ok, score, restricoes_qtd, restricoes_valor, protestos_qtd, acoes_qtd, pdf(Buffer), motivo }
async function consultar(doc) { // eslint-disable-line no-unused-vars
  const s = status();
  return { ok: false, motivo: s.motivo };
}

module.exports = { status, consultar };
