// Source-grep guard (spec §2.1): only the modules listed in SYSTEM_CALLERS may call db.system(), each
// only with its own reasons, and only src/db may import pg or PGlite.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_CALLERS, SYSTEM_REASONS, allowedReasons } from '../src/db/tx.js';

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

/** JavaScript without its comments (good enough for a source guard: a '//' inside a string may cut it short). */
const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:\\'"`])\/\/.*$/gm, '$1');

// Any way of reaching a `system` member: .system, ?.system, ['system'], and destructuring { system } = …
const ACCESS = /(?:\?\.|\.)\s*system\b|\[\s*['"`]system['"`]\s*\]|\{[^{}]*\bsystem\b[^{}]*\}\s*=(?!=)/g;
// The one accepted form: a direct call with a literal reason, e.g. keys.system('crypto', fn)
const DIRECT_CALL = /^\.\s*system\s*\(\s*(['"])([a-z-]+)\1\s*,/;
const TYPEOF_CHECK = /typeof\s+[\w$.]+$/;
/** The capability factories: only the composition root and src/db may name them. */
const FACTORY = /\b(systemFor|createDatabase)\b/;
const COMPOSITION_ROOT = 'src/server.js';

/** @returns {string[]} the problems in one file's text */
function check(file, rawText) {
  if (file.startsWith('src/db/')) return [];
  const text = stripComments(rawText);
  const problems = [];
  if (file !== COMPOSITION_ROOT && FACTORY.test(text)) problems.push('names systemFor/createDatabase outside the composition root');
  const allowed = allowedReasons(file);
  for (const match of text.matchAll(ACCESS)) {
    if (TYPEOF_CHECK.test(text.slice(Math.max(0, match.index - 80), match.index))) continue;
    const reason = DIRECT_CALL.exec(text.slice(match.index))?.[2];
    if (!allowed) problems.push('uses system() but is not in SYSTEM_CALLERS');
    else if (!reason) problems.push('uses system() other than as a direct call with a literal reason');
    else if (!allowed.includes(reason)) problems.push(`uses reason "${reason}", allowed: ${allowed.join(', ')}`);
  }
  return problems;
}

/** @returns {{ file: string, problem: string }[]} */
function violations(files) {
  return files.flatMap((file) => check(file, readFileSync(path.join(root, file), 'utf8')).map((problem) => ({ file, problem })));
}

test('every SYSTEM_CALLERS reason is a known SYSTEM_REASON', () => {
  for (const [file, reasons] of Object.entries(SYSTEM_CALLERS)) {
    for (const reason of reasons) assert.ok(SYSTEM_REASONS.includes(reason), `${file}: ${reason}`);
  }
});

/** The reasons a file passes to system() in its own text. */
const reasonsIn = (text) => new Set([...stripComments(text).matchAll(/\.\s*system\s*\(\s*(['"])([a-z-]+)\1/g)].map((m) => m[2]));

/** The reasons a file uses: its own calls and those of the modules it imports by a relative path. */
function reasonsUsed(file) {
  const text = readFileSync(path.join(root, file), 'utf8');
  const used = reasonsIn(text);
  for (const m of text.matchAll(/from\s+['"](\.{1,2}\/[^'"]+)['"]/g)) {
    const dep = path.join(root, path.dirname(file), m[1]);
    for (const r of reasonsIn(readFileSync(dep, 'utf8'))) used.add(r);
  }
  return used;
}

// Review L5: one file per line, each with only the reasons it uses.
test('SYSTEM_CALLERS lists files, never folders, and gives each only the reasons it uses', () => {
  for (const [file, reasons] of Object.entries(SYSTEM_CALLERS)) {
    assert.ok(!file.endsWith('/'), `${file}: a folder`);
    assert.ok(existsSync(path.join(root, file)), `${file}: no such file`);
    const used = reasonsUsed(file);
    for (const reason of reasons) assert.ok(used.has(reason), `${file}: given "${reason}" but never uses it`);
  }
});

test('only the allowed modules use system(), each by a direct call with its own reasons', () => {
  assert.deepEqual(violations(sourceFiles('src', 'scripts')), []);
});

test('the grep itself catches every way of reaching system()', () => {
  const short = (file, text) => check(file, text).map((p) => p.split(' ').slice(0, 3).join(' '));
  assert.deepEqual(short('src/web/views-routes.js', "await db.system('auth', fn)"), ['uses system() but']);
  assert.deepEqual(short('src/identity/sessions.js', "await db.system('auth', fn)"), []);
  assert.deepEqual(short('src/identity/sessions.js', "await db.system('crypto', fn)"), ['uses reason "crypto",']);
  assert.deepEqual(short('src/identity/sessions.js', 'await db.system(reason, fn)'), ['uses system() other']);
  for (const sneaky of ["db['system']('auth', f)", "db.system.call(db, 'auth', f)", "db.system?.('auth', f)",
    'const s = db.system;', 'const { system: s } = db;', 'const {system} = db;']) {
    assert.ok(check('src/web/x.js', sneaky).length > 0, sneaky);
    assert.ok(check('src/identity/sessions.js', sneaky).length > 0, `${sneaky} (an allowed file still needs a direct call)`);
  }
  assert.deepEqual(check('src/crypto/org-keys.js', "if (typeof db.system !== 'function') throw x;"), []);
  assert.deepEqual(check('src/web/x.js', "// we never call db.system('auth', f) here\n/* nor db.system */"), []);
  assert.ok(check('src/web/x.js', "const s = systemFor('src/crypto/org-keys.js');").length > 0);
  assert.deepEqual(check('src/server.js', "const keys = systemFor('src/crypto/org-keys.js');"), []);
});

test('only src/db imports pg or PGlite', () => {
  const offenders = sourceFiles('src', 'scripts').filter((file) => !file.startsWith('src/db/')
    && /from\s+['"](pg|pg-pool|@electric-sql\/pglite[^'"]*)['"]|import\(\s*['"](pg|@electric-sql\/pglite[^'"]*)['"]/
      .test(readFileSync(path.join(root, file), 'utf8')));
  assert.deepEqual(offenders, []);
});
