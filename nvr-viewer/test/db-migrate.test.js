// The migration runner (spec §3.13) on PGlite, with two sample migrations in a scratch folder.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { openBlankPglite } from './helpers/test-db.js';
import { createPgliteDriver } from '../src/db/pglite-adapter.js';
import { migrate, checkSchema, listMigrations, MIGRATION_LOCK_ID } from '../src/db/migrate.js';

const ONE = `create table app.widgets (id int primary key, name text not null);
-- the runner holds its advisory lock while a migration runs
create table app.lock_seen as
  select count(*)::int n from pg_locks where locktype = 'advisory' and objid = ${MIGRATION_LOCK_ID} and granted;`;
const TWO = `alter table app.widgets add column colour text;
insert into app.widgets (id, name, colour) values (1, 'first', 'red');`;

let dir; let pglite; let driver;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nvr-migrate-'));
  await writeFile(path.join(dir, '0001_widgets.sql'), ONE);
  await writeFile(path.join(dir, '0002_colour.sql'), TWO);
  pglite = await openBlankPglite();
  await pglite.exec(`create role nvr_owner nologin; create role nvr_app nologin noinherit;
    do $$ begin execute format('grant create on database %I to nvr_owner', current_database()); end $$;`);
  driver = createPgliteDriver(pglite);
});

afterEach(async () => {
  await pglite.close();
  await rm(dir, { recursive: true, force: true });
});

const applied = async () => (await pglite.query('select version, name, sha256 from app.schema_migrations order by version')).rows;

test('listMigrations: ordered by number; a misnamed .sql file or a duplicate number is refused', async () => {
  await writeFile(path.join(dir, 'notes.txt'), 'ignored');
  assert.deepEqual((await listMigrations(dir)).map((m) => [m.version, m.name]), [[1, '0001_widgets.sql'], [2, '0002_colour.sql']]);
  await writeFile(path.join(dir, '0003-Bad Name.sql'), 'select 1');
  await assert.rejects(listMigrations(dir), /0003-Bad Name\.sql/);
  await unlink(path.join(dir, '0003-Bad Name.sql'));
  await writeFile(path.join(dir, '0002_again.sql'), 'select 1');
  await assert.rejects(listMigrations(dir), /duplicate migration number 2/);
});

test('applies each file in order, as the owner role, under the advisory lock, and records checksums', async () => {
  const out = await migrate({ driver, dir, role: 'nvr_owner', readers: ['nvr_app'] });
  assert.deepEqual(out, { applied: ['0001_widgets.sql', '0002_colour.sql'], current: 2 });
  const rows = await applied();
  assert.deepEqual(rows.map((r) => [r.version, r.name]), [[1, '0001_widgets.sql'], [2, '0002_colour.sql']]);
  assert.match(rows[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual((await pglite.query('select name, colour from app.widgets')).rows, [{ name: 'first', colour: 'red' }]);
  assert.deepEqual((await pglite.query('select n from app.lock_seen')).rows, [{ n: 1 }]);
  const owner = (await pglite.query("select tableowner from pg_tables where schemaname = 'app' and tablename = 'widgets'")).rows;
  assert.deepEqual(owner, [{ tableowner: 'nvr_owner' }]);
  const locks = (await pglite.query("select count(*)::int n from pg_locks where locktype = 'advisory'")).rows[0].n;
  assert.equal(locks, 0, 'the lock is released afterwards');
});

test('a second run applies nothing; a new file is applied on the next run', async () => {
  await migrate({ driver, dir });
  assert.deepEqual(await migrate({ driver, dir }), { applied: [], current: 2 });
  await writeFile(path.join(dir, '0003_more.sql'), 'create table app.more (id int);');
  assert.deepEqual(await migrate({ driver, dir }), { applied: ['0003_more.sql'], current: 3 });
});

test('refuses to run when an applied file was changed, renamed or removed', async () => {
  await migrate({ driver, dir });
  await writeFile(path.join(dir, '0002_colour.sql'), `${TWO}\n-- edited after it was applied`);
  await assert.rejects(migrate({ driver, dir }), /0002_colour\.sql has changed since it was applied/);
  await writeFile(path.join(dir, '0002_colour.sql'), TWO.replaceAll('\n', '\r\n')); // line endings only: same file
  await migrate({ driver, dir });
  await unlink(path.join(dir, '0002_colour.sql'));
  await assert.rejects(migrate({ driver, dir }), /migration 2 \(0002_colour\.sql\) is applied but its file is missing/);
  await writeFile(path.join(dir, '0002_renamed.sql'), TWO);
  await assert.rejects(migrate({ driver, dir }), /applied as 0002_colour\.sql/);
});

// Review L3: a file numbered below one already applied would run after it, out of the order it was written
// for. Gaps between numbers are fine.
test('a new file numbered below the newest applied one is refused, and nothing is applied; gaps are fine', async () => {
  // Arrange
  await unlink(path.join(dir, '0002_colour.sql'));
  await writeFile(path.join(dir, '0005_later.sql'), 'create table app.later (id int);');
  assert.deepEqual(await migrate({ driver, dir }), { applied: ['0001_widgets.sql', '0005_later.sql'], current: 5 });
  await writeFile(path.join(dir, '0002_colour.sql'), TWO);
  await writeFile(path.join(dir, '0006_next.sql'), 'create table app.next (id int);');

  // Act
  const err = await migrate({ driver, dir }).catch((e) => e);

  // Assert
  assert.equal(err?.name, 'MigrationError');
  assert.match(err.message, /0002_colour\.sql is numbered below 0005_later\.sql, which is already applied/);
  assert.deepEqual((await applied()).map((r) => r.version), [1, 5], 'not even 0006 ran');
  await unlink(path.join(dir, '0002_colour.sql'));
  assert.deepEqual(await migrate({ driver, dir }), { applied: ['0006_next.sql'], current: 6 });
});

test('a failing migration rolls back completely; earlier ones stay applied', async () => {
  await writeFile(path.join(dir, '0002_colour.sql'), `alter table app.widgets add column colour text;\nselect * from nowhere;`);
  await assert.rejects(migrate({ driver, dir }), /0002_colour\.sql failed: .*nowhere/);
  assert.deepEqual((await applied()).map((r) => r.version), [1]);
  const cols = (await pglite.query("select column_name from information_schema.columns where table_name = 'widgets' order by 1")).rows;
  assert.deepEqual(cols.map((c) => c.column_name), ['id', 'name']);
  const locks = (await pglite.query("select count(*)::int n from pg_locks where locktype = 'advisory'")).rows[0].n;
  assert.equal(locks, 0, 'the lock is released after a failure too');
});

test('checkSchema: passes when the newest applied migration is the newest file, refuses otherwise', async () => {
  await assert.rejects(checkSchema(driver, dir), /run npm run migrate/);
  await migrate({ driver, dir, role: 'nvr_owner', readers: ['nvr_app'] });
  assert.deepEqual(await checkSchema(driver, dir), { version: 2 });
  // The app checks as nvr_app, which the runner granted read access to the table.
  const asApp = await pglite.transaction(async (tx) => {
    await tx.query("select set_config('role', 'nvr_app', true)");
    return checkSchema(createPgliteDriver(tx), dir);
  });
  assert.deepEqual(asApp, { version: 2 });
  await writeFile(path.join(dir, '0003_more.sql'), 'select 1;');
  await assert.rejects(checkSchema(driver, dir), /database schema is at 2 but this build expects 3/);
  await unlink(path.join(dir, '0003_more.sql'));
  await unlink(path.join(dir, '0002_colour.sql'));
  await assert.rejects(checkSchema(driver, dir), /database schema is at 2 but this build expects 1/);
});

test('migrate refuses an unsafe role name', async () => {
  await assert.rejects(migrate({ driver, dir, role: 'x; drop' }), TypeError);
  await assert.rejects(migrate({ driver, dir, readers: ['ok', 'Robert"); --'] }), TypeError);
});

test('npm run migrate fails clearly when the URL file is not configured', () => {
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'migrate.js');
  const env = { ...process.env };
  delete env.NVR_APP_DB_MIGRATE_URL_FILE;
  const run = spawnSync(process.execPath, [script], { env, encoding: 'utf8' });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /NVR_APP_DB_MIGRATE_URL_FILE is not set/);
});

test('checkSchema compares the whole set: a missing lower migration or a changed checksum is refused', async () => {
  await migrate({ driver, dir });
  await pglite.query('delete from app.schema_migrations where version = 1');
  await assert.rejects(checkSchema(driver, dir), /0001_widgets\.sql is not applied/);
  await pglite.query("insert into app.schema_migrations (version, name, sha256) values (1, '0001_widgets.sql', $1)", ['0'.repeat(64)]);
  await assert.rejects(checkSchema(driver, dir), /0001_widgets\.sql has changed since it was applied/);
});

test('a migration file may not control the transaction itself; PL/pgSQL begin/end and comments are fine', async () => {
  const body = `create function app.f() returns int language plpgsql as $f$ begin return 1; end $f$;
-- commit; in a comment
select 'commit;' as s, $$ rollback; $$ as t; /* end; */`;
  await writeFile(path.join(dir, '0003_ok.sql'), body);
  await listMigrations(dir);
  for (const bad of ['begin;\ncreate table app.x (id int);\ncommit;', 'create table app.x (id int);\nCOMMIT;',
    'select 1; rollback', 'END;', 'start transaction; select 1;', 'savepoint s1;']) {
    await writeFile(path.join(dir, '0003_ok.sql'), bad);
    await assert.rejects(listMigrations(dir), /0003_ok\.sql must not contain [A-Z ]+: the runner owns the transaction/, bad);
  }
});

test('the advisory lock is tried until a deadline, then refused with a clear error', async () => {
  const tries = [];
  const busy = {
    session: (fn) => fn({
      query: async (sql) => {
        tries.push(sql);
        if (/pg_try_advisory_lock/.test(sql)) return { rows: [{ locked: false }], rowCount: 1 };
        throw new Error(`unexpected ${sql}`);
      },
      exec: async () => { throw new Error('must not run'); },
    }),
  };
  await assert.rejects(migrate({ driver: busy, dir, lockTimeoutMs: 120, lockRetryMs: 20 }),
    /another migration is running \(lock 4242 still held after 120 ms\)/);
  assert.ok(tries.length >= 3, 'it retried');
  assert.ok(tries.every((sql) => !/pg_advisory_lock\(/.test(sql)), 'never the blocking form');
});
