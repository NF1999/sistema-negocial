'use strict';
const { Pool } = require('pg');

// Render exige SSL nas conexões externas ao Postgres.
const useSsl = /render\.com|sslmode=require/.test(process.env.DATABASE_URL || '');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: useSsl ? { rejectUnauthorized: false } : false,
  max: 10,
});

module.exports = {
  pool,
  query: (text, params) => pool.query(text, params),
};
