const { Pool } = require('pg');
const { assertSafeSqlExecution } = require('../utils/sql-security');
require('dotenv').config();

const pool = new Pool({
  host:     process.env.DB_HOST,
  port:     process.env.DB_PORT,
  database: process.env.DB_NAME,
  user:     process.env.DB_USER,
  password: process.env.DB_PASSWORD,
});

pool.on('connect', () => {
  console.log('✅ Connected to PostgreSQL');
});

pool.on('error', (err) => {
  console.error('❌ PostgreSQL error:', err.message);
});

/**
 * Ejecuta una query SQL con parámetros opcionales.
 * @param {string} text  — SQL con $1, $2… placeholders
 * @param {Array}  params — valores de los parámetros
 */
const query = (text, params) => {
  assertSafeSqlExecution(text, params);
  return pool.query(text, params);
};

/**
 * Obtiene un cliente del pool para transacciones manuales.
 * Siempre liberar con client.release() en finally.
 */
const getClient = async () => {
  const client = await pool.connect();
  return new Proxy(client, {
    get(target, prop) {
      if (prop === 'query') {
        return (text, params) => {
          assertSafeSqlExecution(text, params);
          return target.query(text, params);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
};

module.exports = { query, getClient, pool };
