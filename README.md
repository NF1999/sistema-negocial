# Sistema Negocial

Sistema de factoring da **Negocial Factoring** (e da empresa interna **NF**), feito para substituir a Cuper Fac. Uso interno (Leo e Ricardo), web.

## Visão geral

- **Front-end:** página web única em `public/` (layout aprovado — fundo preto, amarelo NF, glassmorphism). Evolui do protótipo para o sistema real, módulo por módulo.
- **Back-end:** Node.js + Express (`server/`), API REST.
- **Banco:** PostgreSQL (`db/schema.sql`), hospedado no Render.
- **Importação:** scripts em `import/` que convertem os CSVs exportados da Cuper para o banco novo, aplicando as regras de migração.

## Estrutura

```
public/              Front-end (protótipo aprovado → sistema real)
server/
  index.js           App Express
  db.js              Conexão Postgres
  routes/            Rotas da API (operacoes.js, ...)
db/
  schema.sql         Esquema do banco (modelo limpo do sistema novo)
  seed/              Dados de apoio (situações, tipos, etc.)
import/
  run-sql.js         Aplica um .sql no banco
  import.js          Importa os CSVs da Cuper (a construir)
docs/
  arquitetura.md     Arquitetura e mapa Cuper → sistema novo
```

## Rodar localmente

```bash
npm install
cp .env.example .env     # preencher DATABASE_URL
npm run schema           # cria as tabelas
npm run import           # importa os dados da Cuper (quando os CSVs estiverem acessíveis)
npm start                # sobe o servidor em http://localhost:3000
```

## Dados

Origem: Cuper Fac (Firebird 2.1), exportada para CSV só das empresas **Negocial (1)** e **NF (2)**.
Volume: ~102.845 borderôs, ~440.625 títulos, ~113.209 cedentes/sacados.
O banco original da Cuper nunca é alterado — trabalhamos sempre sobre cópia de leitura e CSVs.

## Fases

1. Fundação (repositório, banco, esqueleto do servidor e front) ✅
2. Importação dos dados reais → Render
3. Módulo **OPERAÇÕES** (borderôs e títulos) com dados reais
4. Demais módulos: Cobrança, Relatórios, Gráfico, Documentos, Utilitários
