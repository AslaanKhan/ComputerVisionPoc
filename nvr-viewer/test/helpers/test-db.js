// PGlite test databases (spec §14.2). Creating a PGlite cluster and running every migration costs
// seconds, so it happens once per run: the result is dumped (dumpDataDir) to a template file in the
// OS temp folder, keyed by the PGlite version and the migration files' checksums, and each test file
// loads that template in about 0.3 s. node --test runs each file in its own process; whichever builds
// first writes the file (atomically, by rename) and the others reuse it.
//
// The template has the production roles (as deploy/postgres/init.sql makes them, minus logins), and
// the migrations run as nvr_owner, so ownership and grants match production. db.tenant()/db.system()
// switch to nvr_app/nvr_system in every transaction, so row-level security applies as it does there.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { citext } from '@electric-sql/pglite/contrib/citext';
import { createPgliteDriver } from '../../src/db/pglite-adapter.js';
import { createDatabase, SYSTEM_CALLERS } from '../../src/db/tx.js';
import { migrate, listMigrations, checkSchema } from '../../src/db/migrate.js';
import { openPgTestDb } from './test-db-pg.js';

/** Bump when the template's setup (roles, grants, options) changes, to invalidate cached templates. */
const HARNESS_VERSION = 1;
const STALE_MS = 24 * 3600_000;
const CACHE_DIR = path.join(tmpdir(), 'nvr-viewer-test-db');
const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const APP_MIGRATIONS = path.join(APP_ROOT, 'src', 'db', 'migrations');
const PGLITE_VERSION = JSON.parse(readFileSync(path.join(APP_ROOT, 'node_modules', '@electric-sql', 'pglite', 'package.json'), 'utf8')).version;
const EXTENSIONS = Object.freeze({ citext });
/** Set by scripts/test-pg.js (npm run test:pg): a superuser URL of a throwaway Postgres 18 server. */
const PG_URL = process.env.NVR_TEST_DB_URL || null;

/** The roles of spec §3.1, without logins (PGlite has one superuser connection). */
const ROLES_SQL = `
  create role nvr_owner nologin;
  create role nvr_app nologin noinherit;
  create role nvr_system nologin bypassrls;
  do $$ begin execute format('grant create on database %I to nvr_owner', current_database()); end $$;`;

/** @type {Map<string, Promise<Buffer>>} templates already read or built by this process */
const memo = new Map();

/**
 * The template file for a migrations folder (it may not exist yet).
 * @param {string} [migrationsDir]
 * @returns {Promise<string>}
 */
export async function templatePath(migrationsDir = APP_MIGRATIONS) {
  const files = migrationsDir ? await listMigrations(migrationsDir) : [];
  const hash = createHash('sha256').update(`pglite ${PGLITE_VERSION}\nharness ${HARNESS_VERSION}\n`);
  if (!migrationsDir) hash.update('blank\n');
  for (const f of files) hash.update(`${f.name} ${f.sha256}\n`);
  return path.join(CACHE_DIR, `${hash.digest('hex').slice(0, 32)}.tgz`);
}

/** Best effort: drop templates nobody has rebuilt for a day (old migration sets). */
async function pruneStale(keep) {
  for (const name of await readdir(CACHE_DIR).catch(() => [])) {
    const file = path.join(CACHE_DIR, name);
    if (file === keep) continue;
    const info = await stat(file).catch(() => null);
    if (info && Date.now() - info.mtimeMs > STALE_MS) await rm(file, { force: true }).catch(() => {});
  }
}

async function buildTemplate(migrationsDir, file) {
  const pglite = await PGlite.create({ extensions: EXTENSIONS });
  try {
    if (migrationsDir) {
      await pglite.exec(ROLES_SQL);
      await migrate({ driver: createPgliteDriver(pglite), dir: migrationsDir, role: 'nvr_owner', readers: ['nvr_app', 'nvr_system'] });
    }
    const dump = Buffer.from(await (await pglite.dumpDataDir('gzip')).arrayBuffer());
    await mkdir(CACHE_DIR, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, dump);
    // Another process may have won the race; its file is identical, so either copy will do.
    await rename(tmp, file).catch(() => rm(tmp, { force: true }));
    await pruneStale(file);
    return dump;
  } finally {
    await pglite.close();
  }
}

function loadTemplate(migrationsDir) {
  const key = migrationsDir ?? '<blank>';
  if (!memo.has(key)) {
    const load = (async () => {
      const file = await templatePath(migrationsDir);
      try {
        return await readFile(file);
      } catch {
        return buildTemplate(migrationsDir, file);
      }
    })();
    load.catch(() => memo.delete(key));
    memo.set(key, load);
  }
  return memo.get(key);
}

/**
 * A fresh, empty PGlite cluster (no roles, no schema), loaded from a cached blank template: faster
 * than PGlite.create() for tests that set up their own schema.
 * @returns {Promise<PGlite>}
 */
export async function openBlankPglite() {
  return PGlite.create({ loadDataDir: new Blob([await loadTemplate(null)]), extensions: EXTENSIONS });
}

/**
 * Tests may use every reason: db.system(reason, fn) borrows the capability of a module that has it.
 * @param {(caller: string) => import('../../src/db/tx.js').SystemDb} systemFor
 */
function testSystem(systemFor) {
  const byReason = new Map();
  for (const [caller, reasons] of Object.entries(SYSTEM_CALLERS)) {
    const capability = systemFor(caller.endsWith('/') ? `${caller}test.js` : caller);
    for (const reason of reasons) if (!byReason.has(reason)) byReason.set(reason, capability);
  }
  return (reason, fn) => (byReason.has(reason)
    ? byReason.get(reason).system(reason, fn)
    : Promise.reject(new TypeError(`unknown system reason "${reason}"`)));
}

/**
 * @typedef {{ pglite: PGlite, driver: import('../../src/db/tx.js').Driver,
 *   db: import('../../src/db/tx.js').Db & import('../../src/db/tx.js').SystemDb,
 *   systemFor: (caller: string) => import('../../src/db/tx.js').SystemDb,
 *   admin: import('../../src/db/tx.js').Queryable,
 *   checkSchema: () => Promise<{ version: number|null }>, close: () => Promise<void> }} TestDb
 *   db: the app's db plus a test-only system() with every reason (production code never gets one).
 *   systemFor: the real capability factory, for tests that build a module as the composition root does.
 *   admin: the superuser, outside any transaction or role switch: for seeding fixtures and catalog checks.
 */

/**
 * A database with every migration applied, private to the caller. Close it when done. Under
 * NVR_TEST_DB_URL it is a fresh database on that real server (pglite is then null).
 * @param {{ migrationsDir?: string }} [options] migrationsDir: defaults to src/db/migrations
 * @returns {Promise<TestDb>}
 */
export async function openTestDb({ migrationsDir = APP_MIGRATIONS } = {}) {
  if (PG_URL) {
    const template = `nvrt_tpl_${path.basename(await templatePath(migrationsDir), '.tgz').slice(0, 24)}`;
    return openPgTestDb({ url: PG_URL, template, migrationsDir, testSystem });
  }
  const pglite = await PGlite.create({ loadDataDir: new Blob([await loadTemplate(migrationsDir)]), extensions: EXTENSIONS });
  const driver = createPgliteDriver(pglite, { closeWithDb: true });
  const database = createDatabase({ app: driver });
  const db = Object.freeze({ ...database.db, system: testSystem(database.systemFor) });
  return {
    pglite,
    driver,
    db,
    systemFor: database.systemFor,
    admin: Object.freeze({ query: (sql, params) => driver.query(sql, params) }),
    checkSchema: () => checkSchema(database.db, migrationsDir),
    close: () => database.close(),
  };
}

/**
 * Runs fn with a fresh test database and closes it afterwards, whatever happens.
 * @template T
 * @param {(t: TestDb) => Promise<T>} fn
 * @param {{ migrationsDir?: string }} [options]
 * @returns {Promise<T>}
 */
export async function withTestDb(fn, options) {
  const t = await openTestDb(options);
  try {
    return await fn(t);
  } finally {
    await t.close();
  }
}
