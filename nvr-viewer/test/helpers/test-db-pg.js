// The real-Postgres side of the test harness (spec §14.1, the Docker tier). When NVR_TEST_DB_URL is set
// (scripts/test-pg.js sets it), openTestDb() gives each caller a fresh database copied from a template
// database: the template is built once per server (under an advisory lock, since test files run in
// parallel processes) with the production roles, citext created by the superuser as
// deploy/postgres/init.sql does, and every migration applied as nvr_owner. The URL is a superuser's;
// tenant() and system() switch roles exactly as under PGlite.
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { createPgDriver } from '../../src/db/pool.js';
import { createDatabase } from '../../src/db/tx.js';
import { migrate, checkSchema } from '../../src/db/migrate.js';

/** Serialises template builds and database copies across the test processes. */
const TEMPLATE_LOCK = 0x6e767474;
const DB_NAME = /^[a-z0-9_]{1,63}$/;
const POOL_MAX = 4;

/** The cluster roles as init.sql makes them, without logins (the tests connect as the superuser). */
const ROLES_SQL = `do $$ begin
  if not exists (select 1 from pg_roles where rolname = 'nvr_owner') then create role nvr_owner nologin; end if;
  if not exists (select 1 from pg_roles where rolname = 'nvr_app') then create role nvr_app nologin noinherit; end if;
  if not exists (select 1 from pg_roles where rolname = 'nvr_system') then create role nvr_system nologin bypassrls; end if;
end $$`;

/** @param {string} url @param {string} database */
function withDatabase(url, database) {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

/** @param {string} name */
const ident = (name) => {
  if (!DB_NAME.test(name)) throw new TypeError('test database names are lowercase identifiers');
  return name;
};

async function withClient(url, fn) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

async function buildTemplate(admin, url, template, migrationsDir) {
  await admin.query(ROLES_SQL);
  await admin.query(`create database ${ident(template)}`);
  await withClient(withDatabase(url, template), async (c) => {
    await c.query('create extension if not exists citext');
    await c.query(`grant create on database ${ident(template)} to nvr_owner`);
  });
  const driver = createPgDriver({ connectionString: withDatabase(url, template), max: 1 });
  try {
    await migrate({ driver, dir: migrationsDir, role: 'nvr_owner', readers: ['nvr_app', 'nvr_system'] });
  } finally {
    await driver.close();
  }
}

/** Makes (if needed) the template and a fresh copy of it; returns the copy's name. */
async function freshDatabase(url, template, migrationsDir) {
  const name = `nvrt_${process.pid}_${randomBytes(4).toString('hex')}`;
  await withClient(url, async (admin) => {
    await admin.query('select pg_advisory_lock($1)', [TEMPLATE_LOCK]);
    try {
      const found = await admin.query('select 1 from pg_database where datname = $1', [template]);
      if (found.rowCount === 0) await buildTemplate(admin, url, template, migrationsDir);
      await admin.query(`create database ${ident(name)} template ${ident(template)}`);
    } finally {
      await admin.query('select pg_advisory_unlock($1)', [TEMPLATE_LOCK]);
    }
  });
  return name;
}

/**
 * A fresh database on the real server, with every migration applied. Same shape as the PGlite TestDb
 * (pglite is null).
 * @param {{ url: string, template: string, migrationsDir: string,
 *   testSystem: (systemFor: Function) => Function }} options
 */
export async function openPgTestDb({ url, template, migrationsDir, testSystem }) {
  const name = await freshDatabase(url, template, migrationsDir);
  const driver = createPgDriver({ connectionString: withDatabase(url, name), max: POOL_MAX });
  const database = createDatabase({ app: driver });
  return {
    pglite: null,
    driver,
    db: Object.freeze({ ...database.db, system: testSystem(database.systemFor) }),
    systemFor: database.systemFor,
    admin: Object.freeze({ query: (sql, params) => driver.query(sql, params) }),
    url: withDatabase(url, name),
    checkSchema: () => checkSchema(database.db, migrationsDir),
    close: async () => {
      await database.close();
      await withClient(url, (admin) => admin.query(`drop database if exists ${ident(name)} with (force)`));
    },
  };
}
