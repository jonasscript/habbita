const AppError = require('./AppError');

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

function sqlIdentifier(value, allowed = null) {
  const identifier = String(value || '');
  const allowedSet = allowed ? new Set(allowed) : null;

  if (!IDENTIFIER_PATTERN.test(identifier)) {
    throw new AppError('Identificador SQL inválido', 500, 'UNSAFE_SQL_IDENTIFIER');
  }
  if (allowedSet && !allowedSet.has(identifier)) {
    throw new AppError('Identificador SQL no permitido', 500, 'UNSAFE_SQL_IDENTIFIER');
  }
  return identifier;
}

function sqlAssignment(column, paramIndex, allowed = null) {
  return `${sqlIdentifier(column, allowed)} = $${paramIndex}`;
}

function sqlFragment(fragment) {
  const value = String(fragment || '');
  if (!value || /[;\x00]|--|\/\*/.test(stripQuotedStrings(value))) {
    throw new AppError('Fragmento SQL inseguro', 500, 'UNSAFE_SQL_FRAGMENT');
  }
  return value;
}

function maxPlaceholderIndex(sql) {
  const matches = String(sql || '').matchAll(/\$(\d+)/g);
  return [...matches].reduce((max, match) => Math.max(max, Number(match[1])), 0);
}

function stripQuotedStrings(sql) {
  return String(sql || '')
    .replace(/'([^']|'')*'/g, "''")
    .replace(/"([^"]|"")*"/g, '""');
}

function assertSafeSqlExecution(sql, params = []) {
  if (typeof sql !== 'string') {
    throw new AppError('Consulta SQL inválida', 500, 'INVALID_SQL_QUERY');
  }

  const values = Array.isArray(params) ? params : [];
  const maxIndex = maxPlaceholderIndex(sql);
  if (maxIndex > values.length) {
    throw new AppError('Consulta SQL parametrizada inválida', 500, 'INVALID_SQL_PARAMETERS');
  }

  if (values.length > 0) {
    const normalizedSql = stripQuotedStrings(sql).trim().replace(/;+$/g, '');
    if (/[;]|--|\/\*/.test(normalizedSql)) {
      throw new AppError('Consulta SQL parametrizada insegura', 500, 'UNSAFE_SQL_QUERY');
    }
  }
}

module.exports = {
  assertSafeSqlExecution,
  sqlAssignment,
  sqlFragment,
  sqlIdentifier,
};
