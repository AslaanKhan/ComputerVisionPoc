// Source-grep guard (spec §2.1): only the modules listed in SYSTEM_CALLERS may call db.system(), each
// only with its own reasons, and only src/db may import pg or PGlite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_CALLERS, SYSTEM_REASONS } from '../src/db/tx.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Every .js file under the given folders, as app-root-relative paths with forward slashes. */
function sourceFiles(...dirs) {
  const out = [];
  const walk = (rel) => {
    for (const entry of readdirSync(path.join(root, rel), { withFileTypes: true })) {
      const child = `${rel}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else if (/\.(c|m)?js$/.test(entry.name)) out.push(child);
    }
  };
  for (const dir of dirs) walk(dir);
  return out;
}

/** The reasons a file may use, or null when it may not call db.system() at all. */
function allowedReasons(file) {
  for (const [key, reasons] of Object.entries(SYSTEM_CALLERS)) {
    if (key.endsWith('/') ? file.startsWith(key) : file === key) return reasons;
  }
  return null;
}

// `.system(` and also `system (` after a destructuring such as `const { system } = db`.
const CALL = /\.system\s*\(|\bsystem\s*\(\s*['"`]/g;
const REASON_AFTER = /^\s*\(\s*(['"])([a-z-]+)\1\s*,/;

/** @returns {{ file: string, problem: string }[]} */
function violations(files) {
  const found = [];
  for (const file of files) {
    if (file.startsWith('src/db/')) continue;
    const text = readFileSync(path.join(root, file), 'utf8');
    for (const match of text.matchAll(CALL)) {
      const allowed = allowedReasons(file);
      const rest = text.slice(match.index + match[0].lastIndexOf('system') + 'system'.length);
      const reason = REASON_AFTER.exec(rest)?.[2];
      if (!allowed) found.push({ file, problem: 'calls db.system() but is not in SYSTEM_CALLERS' });
      else if (!reason) found.push({ file, problem: 'calls db.system() without a literal reason' });
      else if (!allowed.includes(reason)) found.push({ file, problem: `uses reason "${reason}", allowed: ${allowed.join(', ')}` });
    }
  }
  return found;
}

test('every SYSTEM_CALLERS reason is a known SYSTEM_REASON', () => {
  for (const [file, reasons] of Object.entries(SYSTEM_CALLERS)) {
    for (const reason of reasons) assert.ok(SYSTEM_REASONS.includes(reason), `${file}: ${reason}`);
  }
});

test('only the allowed modules call db.system(), with their own reasons', () => {
  assert.deepEqual(violations(sourceFiles('src', 'scripts')), []);
});

test('the grep itself catches a stray caller, a wrong reason and a computed reason', () => {
  const check = (file, text) => {
    const allowed = allowedReasons(file);
    const out = [];
    for (const match of text.matchAll(CALL)) {
      const reason = REASON_AFTER.exec(text.slice(match.index + match[0].lastIndexOf('system') + 6))?.[2];
      out.push(!allowed ? 'not allowed' : !reason ? 'no literal' : allowed.includes(reason) ? 'ok' : 'wrong reason');
    }
    return out;
  };
  assert.deepEqual(check('src/web/views-routes.js', "await db.system('auth', fn)"), ['not allowed']);
  assert.deepEqual(check('src/identity/sessions.js', "await db.system('auth', fn)"), ['ok']);
  assert.deepEqual(check('src/identity/sessions.js', "await db.system('crypto', fn)"), ['wrong reason']);
  assert.deepEqual(check('src/identity/sessions.js', 'await db.system(reason, fn)'), ['no literal']);
  assert.deepEqual(check('src/platform/console-routes.js', "const { system } = db; system('platform-console', f)"), ['ok']);
});

test('only src/db imports pg or PGlite', () => {
  const offenders = sourceFiles('src', 'scripts').filter((file) => !file.startsWith('src/db/')
    && /from\s+['"](pg|pg-pool|@electric-sql\/pglite[^'"]*)['"]|import\(\s*['"](pg|@electric-sql\/pglite[^'"]*)['"]/
      .test(readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(offenders, []);
});
