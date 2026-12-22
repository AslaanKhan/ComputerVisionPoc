// Migration runner (spec §3.13): NNNN_name.sql files applied in order, one transaction each, recorded
// with their checksum in app.schema_migrations, under a session advisory lock. No "down" migrations:
// rollback is a restore (§15.4). checkSchema() is the startup check that refuses schema drift.
//
// The runner creates schema `app` itself (it holds its own bookkeeping table), so migration 0001 must
// use `create schema if not exists app` rather than plain `create schema app`.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

/** pg_advisory_lock key: only one runner at a time, whatever the number of app copies. */
export const MIGRATION_LOCK_ID = 4242;

const FILE_NAME = /^(\d{4})_[a-z0-9_-]+\.sql$/;
const ROLE_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** @typedef {{ version: number, name: string, sha256: string, sql: string }} Migration */

/** Thrown for every refusal, so callers (and scripts/migrate.js) can tell it from a bug. */
export class MigrationError extends Error {
  /** @param {string} message @param {{ cause?: unknown }} [options] */
  constructor(message, options) { super(message, options); this.name = 'MigrationError'; }
}

/** Line endings don't change SQL, so CRLF and LF copies of a file get the same checksum. */
const checksum = (sql) => createHash('sha256').update(sql.replaceAll('\r\n', '\n')).digest('hex');

/**
 * The migration files of a folder, in order. Other files are ignored; a badly named .sql file or a
 * repeated number is refused.
 * @param {string} dir
 * @returns {Promise<Migration[]>}
 */
export async function listMigrations(dir) {
  const names = (await readdir(dir)).filter((f) => f.toLowerCase().endsWith('.sql')).sort();
  const out = [];
  for (const name of names) {
    const m = FILE_NAME.exec(name);
    if (!m) throw new MigrationError(`migration file ${name} must be named NNNN_lowercase_name.sql`);
    const version = Number(m[1]);
    if (out.at(-1)?.version === version) throw new MigrationError(`duplicate migration number ${version}`);
    const sql = await readFile(path.join(dir, name), 'utf8');
    out.push({ version, name, sha256: checksum(sql), sql });
  }
  return out;
}

/** @param {string} name */
const quoteRole = (name) => {
  if (typeof name !== 'string' || !ROLE_NAME.test(name)) throw new TypeError('role names must be plain identifiers');
  return `"${name}"`;
};

/** Runs fn inside BEGIN … COMMIT on the session, switching to `role` first when one is given. */
async function inTransaction(s, role, fn) {
  await s.query('begin');
  try {
    if (role) await s.query("select set_config('role', $1, true)", [role]);
    await fn();
    await s.query('commit');
  } catch (err) {
    await s.query('rollback').catch(() => {});
    throw err;
  }
}

async function bootstrap(s, role, readers) {
  await inTransaction(s, role, async () => {
    await s.exec(`create schema if not exists app;
      create table if not exists app.schema_migrations (
        version    int primary key,
        name       text not null,
        sha256     text not null check (sha256 ~ '^[0-9a-f]{64}$'),
        applied_at timestamptz not null default now());`);
    for (const reader of readers) {
      await s.exec(`grant usage on schema app to ${reader}; grant select on app.schema_migrations to ${reader};`);
    }
  });
}

/** Every applied migration must still have its file, unchanged, under the same name. */
function verifyApplied(appliedRows, files) {
  const byVersion = new Map(files.map((f) => [f.version, f]));
  for (const row of appliedRows) {
    const file = byVersion.get(row.version);
    if (!file) throw new MigrationError(`migration ${row.version} (${row.name}) is applied but its file is missing`);
    if (file.name !== row.name) throw new MigrationError(`migration ${row.version} is ${file.name} but was applied as ${row.name}`);
    if (file.sha256 !== row.sha256) throw new MigrationError(`${row.name} has changed since it was applied; add a new migration instead`);
  }
}

async function applyOne(s, role, file) {
  try {
    await inTransaction(s, role, async () => {
      await s.exec(file.sql);
      await s.query('insert into app.schema_migrations (version, name, sha256) values ($1, $2, $3)',
        [file.version, file.name, file.sha256]);
    });
  } catch (err) {
    throw new MigrationError(`${file.name} failed: ${err.message}`, { cause: err });
  }
}

/**
 * Applies the pending migrations of `dir`.
 * @param {{ driver: import('./tx.js').Driver, dir: string, role?: string, readers?: string[],
 *   log?: { info?: (message: string) => void } }} options
 *   role: switch to this role in each transaction (the PGlite tests; in production the login role is
 *   nvr_owner already). readers: roles granted read access to app.schema_migrations for checkSchema().
 * @returns {Promise<{ applied: string[], current: number|null }>}
 */
export async function migrate({ driver, dir, role, readers = [], log }) {
  if (role !== undefined) quoteRole(role);
  const readerIds = readers.map(quoteRole);
  const files = await listMigrations(dir);
  return driver.session(async (s) => {
    await s.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
    try {
      await bootstrap(s, role, readerIds);
      const rows = (await s.query('select version, name, sha256 from app.schema_migrations order by version')).rows;
      verifyApplied(rows, files);
      const done = new Set(rows.map((r) => r.version));
      const applied = [];
      for (const file of files.filter((f) => !done.has(f.version))) {
        await applyOne(s, role, file);
        log?.info?.(`migration applied: ${file.name}`);
        applied.push(file.name);
      }
      const current = Math.max(...rows.map((r) => r.version), ...files.map((f) => f.version), -1);
      return { applied, current: current < 0 ? null : current };
    } finally {
      // Never let a failed unlock hide the real error; the server drops the lock with the connection anyway.
      await s.query('select pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => {});
    }
  });
}

/**
 * The startup check: the database's newest applied migration must be the newest file this build ships.
 * @param {import('./tx.js').Queryable} db anything with query(), e.g. the app's db or a driver
 * @param {string} dir
 * @returns {Promise<{ version: number|null }>}
 */
export async function checkSchema(db, dir) {
  const files = await listMigrations(dir);
  const expected = files.length ? files.at(-1).version : null;
  let actual;
  try {
    actual = (await db.query('select max(version) as v from app.schema_migrations')).rows[0].v;
  } catch (err) {
    throw new MigrationError(`cannot read app.schema_migrations (${err.message}); run npm run migrate`, { cause: err });
  }
  if (actual !== expected) {
    throw new MigrationError(`database schema is at ${actual ?? 'nothing'} but this build expects ${expected ?? 'nothing'}; run npm run migrate`);
  }
  return { version: actual };
}
