// A small SQL scanner for the migration runner: it finds the top-level statements of a file, skipping
// comments, quoted strings, quoted identifiers and dollar-quoted bodies (so the BEGIN ... END of a
// PL/pgSQL function is not mistaken for transaction control). It does not understand SQL-standard
// function bodies (BEGIN ATOMIC ... END without dollar quotes): write functions with $$ bodies.

const DOLLAR_TAG = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/;

/** Index just past a quoted run starting at i (quote char q, doubled quote = escaped). */
function skipQuoted(sql, i, q, backslashEscapes) {
  let j = i + 1;
  while (j < sql.length) {
    if (backslashEscapes && sql[j] === '\\') { j += 2; continue; }
    if (sql[j] === q) {
      if (sql[j + 1] === q) { j += 2; continue; }
      return j + 1;
    }
    j += 1;
  }
  return j;
}

/** Index just past a (nestable) block comment starting at i. */
function skipBlockComment(sql, i) {
  let depth = 0;
  let j = i;
  while (j < sql.length) {
    if (sql.startsWith('/*', j)) { depth += 1; j += 2; continue; }
    if (sql.startsWith('*/', j)) { depth -= 1; j += 2; if (depth === 0) return j; continue; }
    j += 1;
  }
  return j;
}

/** The end of whatever non-code run starts at i, or -1 when sql[i] starts ordinary code. */
function skipNonCode(sql, i) {
  const c = sql[i];
  if (sql.startsWith('--', i)) {
    const nl = sql.indexOf('\n', i);
    return nl < 0 ? sql.length : nl + 1;
  }
  if (sql.startsWith('/*', i)) return skipBlockComment(sql, i);
  if (c === "'") return skipQuoted(sql, i, "'", /[eE]/.test(sql[i - 1] ?? '') && !/\w/.test(sql[i - 2] ?? ''));
  if (c === '"') return skipQuoted(sql, i, '"', false);
  if (c === '$' && !/\w/.test(sql[i - 1] ?? '')) {
    const tag = DOLLAR_TAG.exec(sql.slice(i))?.[0];
    if (tag) {
      const end = sql.indexOf(tag, i + tag.length);
      return end < 0 ? sql.length : end + tag.length;
    }
  }
  return -1;
}

/**
 * The top-level statements of a SQL text, with comments, strings and dollar-quoted bodies blanked out
 * (replaced by a space), trimmed, empty ones dropped.
 * @param {string} sql
 * @param {{ keepIdentifiers?: boolean }} [options]  keepIdentifiers: quoted identifiers ("name", U&"name") are
 *   kept as written, quotes included, since they name things as plain words do (the tx guard reads them)
 * @returns {string[]}
 */
export function topLevelStatements(sql, { keepIdentifiers = false } = {}) {
  const out = [];
  let current = '';
  let i = 0;
  while (i < sql.length) {
    const end = skipNonCode(sql, i);
    if (end >= 0) {
      current += keepIdentifiers && sql[i] === '"' ? sql.slice(i, end) : ' ';
      i = end;
      continue;
    }
    if (sql[i] === ';') { out.push(current.trim()); current = ''; } else current += sql[i];
    i += 1;
  }
  out.push(current.trim());
  return out.filter(Boolean);
}

const TRANSACTION_CONTROL = /^(begin|commit|rollback|end|abort|start\s+transaction|savepoint|release|prepare\s+transaction)\b/i;

/**
 * The first top-level statement that controls the transaction (the runner owns the transaction of each
 * file), or null when there is none.
 * @param {string} sql
 * @returns {string|null}
 */
export function findTransactionControl(sql) {
  for (const statement of topLevelStatements(sql)) {
    const hit = TRANSACTION_CONTROL.exec(statement);
    if (hit) return hit[0].replace(/\s+/g, ' ').toUpperCase();
  }
  return null;
}
