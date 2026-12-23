// Race tests that need real, separate connections (spec §14.1): they run only in the Docker tier
// (`npm run test:pg`, which sets NVR_TEST_DB_URL); PGlite is one connection, so under `npm test` they skip.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './helpers/test-db.js';
import { seedCatalogue, seedOrg, seedSite, seedUser } from './helpers/db-seed.js';
import { createPgDriver } from '../src/db/pool.js';
import { migrate, listMigrations, MIGRATION_LOCK_ID } from '../src/db/migrate.js';
import { openTenancyDb, makeOrg, actorFor, addMember, roleId } from './helpers/tenancy-fixture.js';
import { checkLimit } from '../src/tenancy/limits.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createAccessService } from '../src/tenancy/access.js';
import { createGrantsService } from '../src/tenancy/grants.js';

const URL_ = process.env.NVR_TEST_DB_URL;
const skip = URL_ ? false : 'needs real Postgres: npm run test:pg';
const MIGRATIONS = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'db', 'migrations');

const withDb = (url, name) => Object.assign(new URL(url), { pathname: `/${name}` }).toString();
async function adminDo(fn, url = URL_) {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/** An empty database, ready for migrations as nvr_owner (the roles exist once any test db was opened). */
async function blankDatabase(fn) {
  await withTestDb(async () => {}); // makes sure the cluster roles exist
  const name = `nvrt_blank_${randomBytes(4).toString('hex')}`;
  await adminDo((c) => c.query(`create database ${name}`));
  try {
    await adminDo(async (c) => {
      await c.query('create extension if not exists citext');
      await c.query(`grant create on database ${name} to nvr_owner`);
    }, withDb(URL_, name));
    return await fn(withDb(URL_, name));
  } finally {
    await adminDo((c) => c.query(`drop database if exists ${name} with (force)`));
  }
}

test('two runners at once: the advisory lock lets one apply everything and the other nothing', { skip }, async () => {
  await blankDatabase(async (url) => {
    const drivers = [createPgDriver({ connectionString: url, max: 1 }), createPgDriver({ connectionString: url, max: 1 })];
    try {
      const runs = await Promise.all(drivers.map((driver) => migrate({ driver, dir: MIGRATIONS, role: 'nvr_owner' })));
      const counts = runs.map((r) => r.applied.length).sort((a, b) => a - b);
      assert.deepEqual(counts, [0, (await listMigrations(MIGRATIONS)).length]);
    } finally {
      await Promise.all(drivers.map((d) => d.close()));
    }
  });
});

test('a runner gives up with a clear error while another one holds the lock', { skip }, async () => {
  await blankDatabase(async (url) => {
    const holder = new pg.Client({ connectionString: url });
    await holder.connect();
    const driver = createPgDriver({ connectionString: url, max: 1 });
    try {
      await holder.query('select pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);
      await assert.rejects(migrate({ driver, dir: MIGRATIONS, role: 'nvr_owner', lockTimeoutMs: 300, lockRetryMs: 50 }),
        /another migration is running/);
    } finally {
      await driver.close();
      await holder.end();
    }
  });
});

test('a counted limit holds under concurrency when the creating transaction locks the org row', { skip }, async () => {
  await withTestDb(async ({ admin, db }) => {
    await seedCatalogue(admin);
    const org = await seedOrg(admin, { slug: 'race-limit' });
    const site = await seedSite(admin, org);
    const LIMIT = 3;
    const attempt = (i) => db.tenant({ orgIds: [org], writeOrgId: org }, async (q) => {
      await q.query('select id from app.orgs where id = $1 for update', [org]);
      const { rows: [{ n }] } = await q.query('select count(*)::int n from app.recorders where org_id = $1', [org]);
      await q.query('select pg_sleep(0.02)'); // widen the window a race would need
      if (n >= LIMIT) return false;
      await q.query(`insert into app.recorders (public_id, org_id, site_id, name, vendor, connection)
        values ($1, $2, $3, 'Racer', 'auto', 'direct')`, [(0xc0000000 + i).toString(16), org, site]);
      return true;
    });
    const made = await Promise.all(Array.from({ length: 10 }, (_, i) => attempt(i)));
    assert.equal(made.filter(Boolean).length, LIMIT);
    const { rows: [{ n }] } = await admin.query('select count(*)::int n from app.recorders where org_id = $1', [org]);
    assert.equal(n, LIMIT);
  });
});

test('concurrent policy bumps from separate connections never lose an increment', { skip }, async () => {
  await withTestDb(async ({ admin, db }) => {
    await seedCatalogue(admin);
    const org = await seedOrg(admin, { slug: 'race-bump' });
    await admin.query("insert into app.features (key, kind, category, name) values ('race.f', 'switch', 'x', 'x') on conflict do nothing");
    const user = await seedUser(admin, 'racer@race.test');
    const bump = (i) => db.system('platform-console', (q) => q.query(`insert into app.org_feature_overrides
      (org_id, feature_key, enabled, reason, set_by) values ($1, 'race.f', $2, 'race test', $3)
      on conflict (org_id, feature_key) do update set enabled = excluded.enabled`, [org, i % 2 === 0, user]));
    await Promise.all(Array.from({ length: 8 }, (_, i) => bump(i)));
    const { rows: [{ v }] } = await admin.query('select policy_version::int v from app.orgs where id = $1', [org]);
    assert.equal(v, 1 + 8, 'every statement bumped once');
  });
});

test('checkLimit: ten concurrent recorder creates in a free org (limit 1, one there) all get LIMIT_REACHED; '
  + 'in a pro org (limit 4) exactly three more fit', { skip }, async () => {
  const t = await openTenancyDb();
  try {
    const pro = await makeOrg(t, 'race-pro', { plan: 'pro' });
    const { snapshot } = await actorFor(t, pro.org, pro.owner);
    const attempt = (i) => t.db.tenant({ userId: pro.owner, orgIds: [pro.org], writeOrgId: pro.org }, async (q) => {
      await checkLimit(q, { orgId: pro.org, key: 'limit.recorders', entitlements: snapshot.entitlements });
      await q.query('select pg_sleep(0.02)'); // widen the window a race would need
      await q.query(`insert into app.recorders (public_id, org_id, site_id, name, vendor, connection)
        values ($1, $2, $3, 'Racer', 'auto', 'direct')`, [(0xc1000000 + i).toString(16), pro.org, pro.site]);
      return 'made';
    }).catch((err) => err.code);
    const results = await Promise.all(Array.from({ length: 10 }, (_, i) => attempt(i)));
    assert.equal(results.filter((r) => r === 'made').length, 3);
    assert.equal(results.filter((r) => r === 'LIMIT_REACHED').length, 7);
  } finally {
    await t.close();
  }
});

test('two Owners stepping down at the same time: one succeeds, the other gets LAST_OWNER', { skip }, async () => {
  const t = await openTenancyDb();
  try {
    const w = await makeOrg(t, 'race-owners');
    const other = await addMember(t.admin, w.org, 'other@race-owners.test', 'owner');
    const adminRole = await roleId(t.admin, 'admin');
    const members = createMembersService({ db: t.db });
    const actors = [await actorFor(t, w.org, w.owner), await actorFor(t, w.org, other)];
    const results = await Promise.all([[actors[0], w.owner], [actors[1], other]].map(([actor, self]) =>
      members.patch(actor, self, { roleId: adminRole }).then(() => 'ok', (err) => err.code)));
    assert.deepEqual(results.sort(), ['LAST_OWNER', 'ok']);
    const { rows: [{ n }] } = await t.admin.query(`select count(*)::int n from app.memberships m
      join app.roles r on r.id = m.role_id where m.org_id = $1 and r.key = 'owner'`, [w.org]);
    assert.equal(n, 1);
  } finally {
    await t.close();
  }
});

/** An org, one member of it, the services, and how a call ended: 'ok' or its error code. */
async function accessWorld(slug, fn) {
  const t = await openTenancyDb();
  try {
    const w = await makeOrg(t, slug, { plan: 'enterprise' });
    const [guard, viewer] = [await roleId(t.admin, 'guard'), await roleId(t.admin, 'viewer')];
    const [owner, admin] = [await actorFor(t, w.org, w.owner), await actorFor(t, w.org, w.admin)];
    const outcome = (p) => p.then(() => 'ok', (err) => err.code ?? String(err));
    const active = async (id) => (await t.admin.query('select id from app.grants where subject_user_id = $1 and revoked_at is null', [id])).rows;
    const place = (i) => ({ resource: { type: 'camera', id: w.cameras[i] }, roleId: guard });
    await fn({ t, w, viewer, owner, admin, outcome, active, place,
      access: createAccessService({ db: t.db }), grants: createGrantsService({ db: t.db }), members: createMembersService({ db: t.db }) });
  } finally {
    await t.close();
  }
}

/** Holds a row lock in one connection until every call started by `start` waits for it, then lets them all go. */
async function heldBack(t, sql, params, start, waiting) {
  const holder = new pg.Client({ connectionString: t.url });
  await holder.connect();
  try {
    await holder.query('begin');
    await holder.query(sql, params);
    const calls = start();
    for (let i = 0; ; i += 1) {
      const { rows: [{ n }] } = await t.admin.query(`select count(*)::int n from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`);
      if (n >= waiting) break;
      assert.ok(i < 500, `${n} of ${waiting} calls wait for the lock`);
      await new Promise((r) => { setTimeout(r, 10); });
    }
    await holder.query('commit');
    return await Promise.all(calls);
  } finally {
    await holder.end();
  }
}
const MEMBER_LOCK = 'select 1 from app.memberships where org_id = $1 and user_id = $2 for update';

test('two people save the same "give access" screen at once: one is saved, the other is told it changed', { skip }, async () => {
  await accessWorld('race-access', async ({ t, w, viewer, owner, admin, outcome, active, place, access }) => {
    const give = (actor, seen, more = {}) => outcome(access.give(actor, { subject: { type: 'user', id: w.viewer }, access: [place(0)], seen, ...more }));
    const seen = { roleId: viewer, grantIds: [] };
    const added = await heldBack(t, MEMBER_LOCK, [w.org, w.viewer], () => [give(owner, seen), give(admin, seen)], 2);
    assert.deepEqual(added.sort(), ['STALE', 'ok']);
    const [one] = await active(w.viewer);
    // Without `seen` (an API caller), replacing the same share twice still replaces it once.
    const replaced = await heldBack(t, MEMBER_LOCK, [w.org, w.viewer], () => [give(owner, undefined, { revoke: [one.id] }), give(admin, undefined, { revoke: [one.id] })], 2);
    assert.deepEqual(replaced.sort(), ['STALE', 'ok']);
    assert.equal((await active(w.viewer)).length, 1);
  });
});

test('a share taken away by its own route while the screen replaces it: STALE, and nothing is added', { skip }, async () => {
  await accessWorld('race-revoke', async ({ t, w, owner, admin, outcome, active, place, access, grants }) => {
    const made = await grants.create(owner, { subject: { type: 'user', id: w.viewer }, ...place(0) });
    const holder = new pg.Client({ connectionString: t.url });
    await holder.connect();
    try {
      await holder.query('begin');
      await holder.query('update app.grants set revoked_at = now() where id = $1', [made.id]);
      const giving = outcome(access.give(admin, { subject: { type: 'user', id: w.viewer }, access: [place(1)], revoke: [made.id] }));
      await new Promise((r) => { setTimeout(r, 200); });
      await holder.query('commit');
      assert.equal(await giving, 'STALE');
    } finally {
      await holder.end();
    }
    assert.deepEqual(await active(w.viewer), []);
  });
});

test('a member removed while they are being given access is left with no share, by either route', { skip }, async () => {
  await accessWorld('race-remove', async ({ t, w, owner, admin, outcome, active, place, access, grants, members }) => {
    // An Admin without grants.crossOrg: a share made after the removal would be one outside the org.
    const inside = { ...admin, snapshot: { ...admin.snapshot, membership: { ...admin.snapshot.membership,
      perms: new Set([...admin.snapshot.membership.perms].filter((p) => p !== 'grants.crossOrg')) } } };
    const ways = [(subject) => access.give(inside, { subject, access: [place(0)] }), (subject) => grants.create(inside, { subject, ...place(0) })];
    for (const [i, way] of [...ways, ...ways].entries()) {
      const id = await addMember(t.admin, w.org, `gone${i}@race-remove.test`, 'viewer');
      const give = () => outcome(way({ type: 'user', id }));
      const remove = () => outcome(members.remove(owner, id));
      const results = await heldBack(t, MEMBER_LOCK, [w.org, id], () => (i < 2 ? [give(), remove()] : [remove(), give()]), 2);
      assert.ok(results.includes('ok'), String(results));
      assert.deepEqual(await active(id), [], `round ${i}: ${results}`);
      assert.equal((await t.admin.query('select 1 from app.memberships where user_id = $1', [id])).rows.length, 0);
    }
  });
});
