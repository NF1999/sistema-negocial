'use strict';
// Roda um arquivo .sql no banco (ex.: criar o esquema).
// Uso: node import/run-sql.js db/schema.sql
require('dotenv').config();
const fs = require('fs');
const { pool } = require('../server/db');

(async () => {
  const file = process.argv[2];
  if (!file) { console.error('Uso: node import/run-sql.js <arquivo.sql>'); process.exit(1); }
  const sql = fs.readFileSync(file, 'utf8');
  try {
    await pool.query(sql);
    console.log(`OK: ${file} aplicado.`);
  } catch (err) {
    console.error('Erro:', err.message);
    process.exit(1);
  } finally {
    await pool.end();
  }
})();
