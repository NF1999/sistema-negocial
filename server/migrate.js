'use strict';
// Runner de migrações: aplica os .sql de server/migrations ainda não aplicados,
// cada um numa transação (tudo ou nada), registrando em _migrations.
// Roda no startup — no Render o servidor alcança o próprio Postgres.
const fs = require('fs');
const path = require('path');
const { pool } = require('./db');

async function runMigrations() {
  const dir = path.join(__dirname, 'migrations');
  if (!fs.existsSync(dir)) return;
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
  if (!files.length) return;
  const client = await pool.connect();
  try {
    await client.query(
      'create table if not exists _migrations (name text primary key, applied_at timestamptz not null default now())'
    );
    const done = new Set((await client.query('select name from _migrations')).rows.map((r) => r.name));
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = fs.readFileSync(path.join(dir, f), 'utf8');
      console.log('[migrate] aplicando', f);
      try {
        await client.query('begin');
        await client.query(sql);
        await client.query('insert into _migrations(name) values ($1)', [f]);
        await client.query('commit');
        console.log('[migrate] ok', f);
      } catch (e) {
        await client.query('rollback');
        console.error('[migrate] FALHOU', f, '-', e.message);
        throw e;
      }
    }
  } finally {
    client.release();
  }
}

module.exports = { runMigrations };
