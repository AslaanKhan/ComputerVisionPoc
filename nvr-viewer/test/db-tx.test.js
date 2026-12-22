// The DB layer's tiny interface (spec §2.1, §4.2): query, tenant and system, on the PGlite adapter.
// Roles and a tenant table are set up by hand here; test/helpers/test-db.js builds them from migrations.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openBlankPglite } from './helpers/test-db.js';
import { createPgliteDriver } from '../src/db/pglite-adapter.js';
import { createDatabase, SYSTEM_REASONS, SYSTEM_CALLERS, allowedReasons } from '../src/db/tx.js';
import { refuse } from '../src/db/tx-guard.js';

const ORG_A = '0190f0c0-0000-7000-8000-00000000000a';
const ORG_B = '0190f0c0-0000-7000-8000-00000000000b';
const USER = '0190f0c0-0000-7000-8000-0000000000aa';

let pglite; let db; let systemFor;

before(async () => {
  pglite = await openBlankPglite();
  await pglite.exec(`
    create role nvr_owner nologin;
    create role nvr_app nologin noinherit;
    create role nvr_system nologin bypassrls;
    create schema app authorization nvr_owner;
    grant usage on schema app to nvr_app, nvr_system;
    set role nvr_owner;
    create table app.things (id serial primary key, org_id uuid not null, name text not null);
    alter table app.things enable row level security;
    alter table app.things force row level security;
    create policy tenant_read on app.things for select
      using (org_id = any (coalesce(string_to_array(nullif(current_setting('app.org_ids', true), ''), ',')::uuid[], '{}')));
    create policy tenant_write on app.things for all
      using (org_id = nullif(current_setting('app.org_id', true), '')::uuid)
      with check (org_id = nullif(current_setting('app.org_id', true), '')::uuid);
    grant select, insert, update, delete on app.things to nvr_app, nvr_system;
    grant usage on sequence app.things_id_seq to nvr_app, nvr_system;
    reset role;
  `);
  await pglite.query('insert into app.things (org_id, name) values ($1, $2), ($3, $4)', [ORG_A, 'a1', ORG_B, 'b1']);
  ({ db, systemFor } = createDatabase({ app: createPgliteDriver(pglite) }));
});

after(async () => { await pglite.close(); });

const names = (q) => q.query('select name from app.things order by name').then((r) => r.rows.map((x) => x.name));

test('SYSTEM_REASONS is the frozen list from the spec', () => {
  assert.ok(Object.isFrozen(SYSTEM_REASONS));
  assert.deepEqual([...SYSTEM_REASONS].sort(), ['auth', 'bootstrap', 'crypto', 'device-lookup', 'migrate-json', 'outbox',
    'platform-console', 'policy-load', 'retention', 'scheduler', 'share-link', 'throttle']);
});

test('tenant() runs as nvr_app with the context set for this transaction only', async () => {
  const seen = await db.tenant({ userId: USER, orgIds: [ORG_A], writeOrgId: ORG_A, requestId: 'req-1' }, async (q) =>
    (await q.query(`select current_user u, current_setting('app.user_id') uid, current_setting('app.org_ids') ids,
      current_setting('app.org_id') w, current_setting('app.request_id') rid, current_setting('statement_timeout') st`)).rows[0]);
  assert.deepEqual(seen, { u: 'nvr_app', uid: USER, ids: ORG_A, w: ORG_A, rid: 'req-1', st: '5s' });
  const afterTx = (await pglite.query("select current_user u, coalesce(current_setting('app.org_ids', true), '') ids")).rows[0];
  assert.deepEqual(afterTx, { u: 'postgres', ids: '' });
});

test('row-level security: org A sees only its rows, an empty context sees none, A+B sees both', async () => {
  assert.deepEqual(await db.tenant({ orgIds: [ORG_A] }, names), ['a1']);
  assert.deepEqual(await db.tenant({ orgIds: [ORG_B] }, names), ['b1']);
  assert.deepEqual(await db.tenant({ orgIds: [] }, names), []);
  assert.deepEqual(await db.tenant({ orgIds: [ORG_A, ORG_B] }, names), ['a1', 'b1']);
});

test('a write into another org is refused and a read-only context cannot write', async () => {
  await assert.rejects(db.tenant({ orgIds: [ORG_A], writeOrgId: ORG_A }, (q) =>
    q.query('insert into app.things (org_id, name) values ($1, $2)', [ORG_B, 'sneaky'])), /row-level security/);
  await assert.rejects(db.tenant({ orgIds: [ORG_A] }, (q) =>
    q.query('insert into app.things (org_id, name) values ($1, $2)', [ORG_A, 'ro'])), /row-level security/);
  const hit = await db.tenant({ orgIds: [ORG_A], writeOrgId: ORG_A }, (q) =>
    q.query("update app.things set name = 'x' where name = 'b1'"));
  assert.equal(hit.rowCount, 0);
});

test('tenant() rolls back when the callback throws', async () => {
  await assert.rejects(db.tenant({ orgIds: [ORG_A], writeOrgId: ORG_A }, async (q) => {
    await q.query('insert into app.things (org_id, name) values ($1, $2)', [ORG_A, 'rolled-back']);
    throw new Error('boom');
  }), /boom/);
  assert.deepEqual(await db.tenant({ orgIds: [ORG_A] }, names), ['a1']);
});

test('tenant() refuses a malformed context before touching the database', async () => {
  const bad = [
    null,
    { orgIds: 'not-an-array' },
    { orgIds: ['not-a-uuid'] },
    { orgIds: [`${ORG_A},${ORG_B}`] },
    { orgIds: [ORG_A], writeOrgId: ORG_B },
    { orgIds: [ORG_A], userId: 'admin' },
    { orgIds: [ORG_A], requestId: 'x'.repeat(200) },
    { orgIds: [ORG_A], requestId: 'bad\nline' },
  ];
  for (const ctx of bad) {
    await assert.rejects(db.tenant(ctx, names), (err) => err instanceof TypeError, JSON.stringify(ctx));
  }
});

test('two statements in one query cannot be smuggled in (no RESET ROLE)', async () => {
  await assert.rejects(createPgliteDriver(pglite).transaction((q) => q.query('reset role; select 1')),
    /cannot insert multiple commands/);
  await assert.rejects(db.tenant({ orgIds: [ORG_A] }, (q) => q.query('select 1; reset role')),
    /not allowed|cannot insert multiple commands/);
});

test('db has no system(); only a capability from systemFor(caller) has it, limited to that caller\'s reasons', async () => {
  assert.deepEqual(Object.keys(db).sort(), ['query', 'tenant']);
  assert.ok(Object.isFrozen(db));
  assert.throws(() => systemFor('src/web/routes.js'), /not in SYSTEM_CALLERS/);
  assert.throws(() => systemFor('src/platform/../web/routes.js'), /not in SYSTEM_CALLERS/);
  const keys = systemFor('src/crypto/org-keys.js');
  assert.deepEqual(Object.keys(keys), ['system']);
  await assert.rejects(keys.system('auth', names), /"auth" is not allowed for src\/crypto\/org-keys\.js/);
  await assert.rejects(keys.system('because', names), /not allowed/);
  const seen = await keys.system('crypto', async (q) => ({
    u: (await q.query('select current_user u')).rows[0].u, names: await names(q),
  }));
  assert.deepEqual(seen, { u: 'nvr_system', names: ['a1', 'b1'] });
  assert.deepEqual(allowedReasons('src/platform/orgs.js'), ['platform-console']);
  assert.equal(allowedReasons('src/web/routes.js'), null);
  // Review L5: one file each, so a folder name or a file beside a listed one gets nothing.
  assert.equal(allowedReasons('src/platform/'), null);
  assert.equal(allowedReasons('src/platform/new-thing.js'), null);
  assert.equal(allowedReasons('toString'), null, 'only the list\'s own entries');
  await assert.rejects(systemFor('src/platform/orgs.js').system('bootstrap', names), /not allowed/);
});

test('system() reports its reason to the debug logger only', async () => {
  const lines = [];
  const logged = createDatabase({ app: createPgliteDriver(pglite), log: { debug: (m) => lines.push(m) } });
  await logged.systemFor('src/identity/throttle.js').system('throttle', (q) => q.query('select 1'));
  assert.deepEqual(lines, ['db.system: throttle']);
});

test('a callback cannot leave its transaction or change its role or context', async () => {
  const ctx = { orgIds: [ORG_A], writeOrgId: ORG_A };
  const tries = ['reset role', 'RESET ALL', "set role postgres", 'commit', '/* hi */ rollback', 'begin',
    "select set_config('app.org_ids', $1, false)", "select pg_catalog.set_config('role', 'postgres', true)",
    "do $$ begin execute 'reset role'; end $$", 'savepoint s', 'discard all'];
  for (const sql of tries) {
    await assert.rejects(db.tenant(ctx, (q) => q.query(sql, sql.includes('$1') ? [ORG_B] : [])),
      (err) => err.code === 'TX_GUARD', sql);
  }
  const quoted = await db.tenant(ctx, async (q) => (await q.query("select 'reset role; commit' s")).rows[0].s);
  assert.equal(quoted, 'reset role; commit');
});

// Review L1: a quoted identifier names the same function, so the guard must still see it.
test('set_config called by a quoted or Unicode-escaped name is refused too', async () => {
  const ctx = { orgIds: [ORG_A], writeOrgId: ORG_A };
  const tries = ['select "set_config"(\'app.org_ids\', $1, false)', 'select pg_catalog."set_config"(\'app.org_ids\', $1, false)',
    'select "pg_catalog"."set_config" (\'app.org_ids\', $1, false)', 'select * from "set_config"(\'app.org_ids\', $1, false)',
    'select U&"set\\005fconfig"(\'app.org_ids\', $1, false)'];
  for (const sql of tries) {
    assert.throws(() => refuse(sql), (err) => err.code === 'TX_GUARD', `refused before it runs: ${sql}`);
    await assert.rejects(db.tenant(ctx, (q) => q.query(sql, [ORG_B])), (err) => err.code === 'TX_GUARD', sql);
  }
  const named = await db.tenant(ctx, async (q) => (await q.query('select 1 as "set_config", 2 as "x;y"')).rows[0]);
  assert.deepEqual(named, { set_config: 1, 'x;y': 2 }, 'a column merely named so is fine');
});

test('a context changed by a way the lexical guard misses is caught before commit, and rolled back', async () => {
  // A function the callback may call, standing in for any route the statement filter cannot see.
  await pglite.exec(`create or replace function app.widen() returns text language sql
    as $$ select set_config('app.org_ids', '${ORG_A},${ORG_B}', false) $$;
    grant execute on function app.widen() to nvr_app;`);
  await assert.rejects(db.tenant({ orgIds: [ORG_A], writeOrgId: ORG_A }, async (q) => {
    await q.query('insert into app.things (org_id, name) values ($1, $2)', [ORG_A, 'widened']);
    await q.query('select app.widen()');
  }), (err) => err.code === 'TX_GUARD');
  assert.deepEqual(await db.tenant({ orgIds: [ORG_A] }, names), ['a1'], 'the insert was rolled back');
  const after = (await pglite.query("select coalesce(current_setting('app.org_ids', true), '') ids")).rows[0].ids;
  assert.equal(after, '', 'the session setting was rolled back too');
});

test('query() runs as the tenant role with an empty context', async () => {
  const r = await db.query('select current_user u, (select count(*)::int from app.things) n');
  assert.deepEqual(r.rows, [{ u: 'nvr_app', n: 0 }]);
  assert.equal(typeof r.rowCount, 'number');
});

test('createDatabase refuses unsafe role names and a missing driver', () => {
  assert.throws(() => createDatabase({}), TypeError);
  assert.throws(() => createDatabase({ app: createPgliteDriver(pglite), roles: { tenant: 'x; drop', system: 'nvr_system' } }), TypeError);
});
