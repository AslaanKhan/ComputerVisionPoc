// The PGlite test harness (test/helpers/test-db.js, spec §14.2): a template built once from the real
// migrations, loaded per test file, with the production roles and the role switch in tenant()/system().
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openTestDb, withTestDb, templatePath } from './helpers/test-db.js';

const ORG_A = '0190f0c0-0000-7000-8000-00000000000a';
const ORG_B = '0190f0c0-0000-7000-8000-00000000000b';

let dir;
/** This run's own templates, removed afterwards (each run makes a unique one). */
const made = [];

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'nvr-harness-'));
  // A unique comment gives this run its own template, so the build path is exercised every time.
  await writeFile(path.join(dir, '0001_base.sql'), `-- run ${randomUUID()}
create extension if not exists citext;
create table app.people (id serial primary key, org_id uuid not null, email citext not null);
alter table app.people enable row level security;
alter table app.people force row level security;
create policy tenant_read on app.people for select
  using (org_id = any (coalesce(string_to_array(nullif(current_setting('app.org_ids', true), ''), ',')::uuid[], '{}')));
create policy tenant_write on app.people for all
  using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
  with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
grant select, insert on app.people to nvr_app, nvr_system;
grant usage on sequence app.people_id_seq to nvr_app, nvr_system;`);
});

after(async () => {
  made.push(await templatePath(dir));
  for (const file of made) await rm(file, { force: true });
  await rm(dir, { recursive: true, force: true });
});

test('the template has the production roles, and migrations ran as nvr_owner', async () => {
  await withTestDb(async ({ pglite }) => {
    const roles = (await pglite.query(`select rolname, rolinherit, rolbypassrls, rolcanlogin from pg_roles
      where rolname like 'nvr\\_%' order by rolname`)).rows;
    assert.deepEqual(roles, [
      { rolname: 'nvr_app', rolinherit: false, rolbypassrls: false, rolcanlogin: false },
      { rolname: 'nvr_owner', rolinherit: true, rolbypassrls: false, rolcanlogin: false },
      { rolname: 'nvr_system', rolinherit: true, rolbypassrls: true, rolcanlogin: false },
    ]);
    const owner = (await pglite.query("select tableowner from pg_tables where schemaname = 'app' and tablename = 'people'")).rows;
    assert.deepEqual(owner, [{ tableowner: 'nvr_owner' }]);
  }, { migrationsDir: dir });
});

test('tenant() and system() switch roles; RLS and citext work', async () => {
  await withTestDb(async ({ db }) => {
    await db.tenant({ orgIds: [ORG_A], writeOrgId: ORG_A }, (q) =>
      q.query('insert into app.people (org_id, email) values ($1, $2)', [ORG_A, 'Ann@Example.com']));
    await db.system('bootstrap', (q) => q.query('insert into app.people (org_id, email) values ($1, $2)', [ORG_B, 'b@b.com']));
    const a = await db.tenant({ orgIds: [ORG_A] }, async (q) => ({
      user: (await q.query('select current_user u')).rows[0].u,
      found: (await q.query('select email from app.people where email = $1', ['ann@EXAMPLE.com'])).rows.length,
      total: (await q.query('select count(*)::int n from app.people')).rows[0].n,
    }));
    assert.deepEqual(a, { user: 'nvr_app', found: 1, total: 1 });
    const all = await db.system('bootstrap', async (q) => (await q.query('select current_user u, count(*)::int n from app.people group by 1')).rows);
    assert.deepEqual(all, [{ u: 'nvr_system', n: 2 }]);
  }, { migrationsDir: dir });
});

test('each open starts from the template: one test file cannot see another one\'s rows', async () => {
  const one = await openTestDb({ migrationsDir: dir });
  const two = await openTestDb({ migrationsDir: dir });
  try {
    await one.db.system('bootstrap', (q) => q.query('insert into app.people (org_id, email) values ($1, $2)', [ORG_A, 'x@x.com']));
    const seen = await two.db.system('bootstrap', async (q) => (await q.query('select count(*)::int n from app.people')).rows[0].n);
    assert.equal(seen, 0);
  } finally {
    await one.close();
    await two.close();
  }
});

test('the template is built once and then reused; a changed migration gets a new one', async () => {
  const file = await templatePath(dir);
  made.push(file);
  assert.ok(existsSync(file));
  const before1 = (await stat(file)).mtimeMs;
  await withTestDb(async () => {}, { migrationsDir: dir });
  assert.equal((await stat(file)).mtimeMs, before1);
  await writeFile(path.join(dir, '0002_more.sql'), 'create table app.more (id int);');
  assert.notEqual(await templatePath(dir), file);
});

test('the default template uses the app migrations and passes the startup schema check', async () => {
  await withTestDb(async ({ checkSchema }) => {
    await checkSchema();
  });
});
