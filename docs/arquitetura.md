# Arquitetura e mapa de migração

## Stack

- **Front-end:** HTML/CSS/JS (sem framework pesado), servido estático pelo Express. Parte do protótipo aprovado (layout preto + amarelo NF, glassmorphism). Cada módulo vira "vivo" conectando à API.
- **Back-end:** Node.js + Express, API REST em `/api/*`.
- **Banco:** PostgreSQL no Render.
- **Hospedagem:** Render — 1 Web Service (Node) + 1 Postgres.

## Princípios

- O banco novo usa um **modelo limpo e próprio** (nomes em português, tipos modernos), não copia os tipos Firebird da Cuper.
- Os **IDs originais da Cuper são preservados** (ex.: `pessoa.id = CSA_CODIGO_ID`) para manter os vínculos entre borderô, título, sacado e cedente na importação.
- **Cadastro único:** `pessoa` unifica cedente e sacado (flags `eh_cedente` / `eh_sacado`). Todo cedente já serve como sacado.

## Mapa Cuper → sistema novo

| Cuper (CSV) | Tabela nova | Observações |
|---|---|---|
| EMPRESA (só 1,2) | empresa | 1=Negocial (oficial), 2=NF |
| CEDENTE_SACADO | pessoa | CSA_TIPO C/S/A → flags; só as pessoas usadas pelos borderôs 1/2 |
| CONTA_CEDENTE_SACADO | conta_bancaria | |
| CEDENTE_FIADOR | fiador | |
| LIMITE_CEDENTE_SACADO | limite | |
| LOG_RESTRICOES | log_restricao | |
| BORDERO_MESTRE (empresa 1,2) | bordero | filtro BOM_EMPRESA_ID IN (1,2) |
| BORDERO_DETALHE | titulo | liga por BOD_BORDERO_MESTRE_ID / BOD_SACADO_ID |
| BANCO / AGENCIA | banco / agencia | |
| TIPO_DOCUMENTO | tipo_documento | |
| TIPO_DOCUMENTO_STATUS | situacao_titulo | 1 Carteira ... 9 Retirado de Serasa |
| PORTADORES / CLASSE / ATIV_PROFISSIONAL / RISCOS_SCORE / RESTRICOES | lookups | |

## Regras de migração (aplicadas na importação, nunca no original)

1. **Filtro de empresa:** só borderôs com `BOM_EMPRESA_ID IN (1,2)`; só pessoas referenciadas por esses borderôs/títulos.
2. **Sacado coringa:** onde o sacado do título for o coringa *A A A Cliente* (CPF 888.888.888-88), **trocar pelo próprio cedente do borderô** e marcar `titulo.era_coringa = true`. O cadastro do coringa **não** é migrado.
3. **Trava anti-duplicidade (nas novas operações, não na migração):** bloquear o mesmo `numero_doc` para o mesmo sacado + mesmo cedente; avisar (sem bloquear) se o mesmo número aparecer com outro cedente.

## Controle de cobrança (tique)

- `titulo.cobranca_remessa` = enviado ao banco (remessa CNAB) → **tique amarelo**.
- `titulo.cobranca_retorno` = retorno do banco confirmou → **tique verde**.

## Situações do título (TIPO_DOCUMENTO_STATUS)

1 Carteira · 2 Acordo financeiro · 3 Cheque reapresentado · 4 Cheque devolvido · 5 Títulos irrecuperáveis · 6 Acordo jurídico · 7 Cartório · 8 Negativado na Serasa (Sisconvem) · 9 Retirado de Serasa.

## Análise de crédito (Geraldo)

- **Regras fixas, custo zero** em `server/credito_regras.js` (função pura) e `server/routes/credito.js` (levantamento dos dados).
  Base: apostilas de crédito para factoring enviadas pelo Leo. Nota de 0 a 1000 pelos 6 Cs
  (Caráter 300, Capacidade 200, Capital 150, Colateral 100, Condições 150, Conglomerado 100) → classe A–E.
- Política (constante `POLITICA`, ajustável): sacado ≤ 2% da carteira em aberto, cedente ≤ 10%, compra ≤ 1/3 do faturamento
  mensal do cedente (até 50% em exceção), limite ≤ 20% do PL, 3 dias de tolerância, limite inicial de cliente novo
  (sacado R$ 5.000,00, cedente R$ 20.000,00), fator por classe (A 1,00 · B 0,75 · C 0,50 · D 0,25 · E 0).
- Fontes: histórico interno (títulos, vencidos, recompras, ocorrências dos últimos 5 anos, pendências, documentos, fiador),
  Receita Federal (BrasilAPI: situação, abertura, capital, sócios) e dados digitados da consulta Serasa / balanço.
- Alertas de fraude: sacado com a mesma raiz de CNPJ, telefone ou e-mail do cedente; volume do mês > 2× a média.
- Cada análise fica em `credito_analise`. O botão "Aplicar limite sugerido" (Diretoria) grava em `pessoa.limite`/`limite_sacado`.
- **IA só na pesquisa na internet** (`POST /api/credito/pesquisa-ia`): Claude (`claude-opus-5-5`, ferramenta de busca web)
  procura processos, notícias, reputação e site, e escreve o parecer. Só para CNPJ. Precisa de `ANTHROPIC_API_KEY` no Render;
  sem a chave o resto funciona normalmente. Teto: `CREDITO_IA_LIMITE_MES` (padrão 100 pesquisas/mês). Cada pesquisa
  grava parecer, fontes, tokens e custo estimado em `credito_ia`.
- **Serasa (02/12/2026):** tela com cedente em cima e sacado embaixo; só analisa quem for preenchido e só consulta a Serasa
  com a caixa "Consultar Serasa" marcada. Decisão do Leo: robô no site com o login dele (`SERASA_USUARIO`/`SERASA_SENHA`
  no Render). `server/serasa.js` ainda é o esqueleto (telas do site não mapeadas). O PDF de uma consulta feita à mão pode ser
  anexado: vai para a pasta do sacado (Consultas de crédito) ou do cedente (Documentos dos cedentes) no Drive.
