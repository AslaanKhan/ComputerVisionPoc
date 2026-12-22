// T3.1 + T3.2 against the real schema (PGlite): the snapshot loader's SQL, the one-query version check,
// and every bump trigger seen through the cache on the next request.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import { seedOrg, seedSite, seedUser, seedRecorder, seedCamera, seedMembership } from './helpers/db-seed.js';
import { syncCatalogue } from '../src/policy/sync.js';
import { loadSnapshot, fetchVersions } from '../src/policy/snapshot.js';
import { createSnapshotCache } from '../src/policy/cache.js';
import { can } from '../src/policy/can.js';

let t;
let w;   // the fixture world: ids
const NOW = Date.now();
const policyDb = () => t.systemFor('src/policy/snapshot.js');
const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const roleId = async (key) => (await one('select id from app.roles where key = $1 and org_id is null', [key])).id;

async function seedWorld() {
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const acme = await seedOrg(t.admin, { slug: 'acme', plan: 'business' });
  const partner = await seedOrg(t.admin, { slug: 'partner', plan: 'business' });
  const site = await seedSite(t.admin, acme);
  const recorder = await seedRecorder(t.admin, acme, site, { publicId: 'a1b2c3d4' });
  const camera = await seedCamera(t.admin, acme, recorder, 1);
  const [own, view, out] = await Promise.all(['own@x.test', 'view@x.test', 'out@x.test'].map((e) => seedUser(t.admin, e)));
  await seedMembership(t.admin, acme, own, await roleId('owner'));
  await seedMembership(t.admin, acme, view, await roleId('viewer'));
  await seedMembership(t.admin, partner, out, await roleId('owner'));
  // A custom role of acme (PTZ only), given to the viewer on the camera.
  const ptzRole = (await one(`insert into app.roles (org_id, name, scope) values ($1, 'PTZ', 'org') returning id`,
    [acme])).id;
  await t.admin.query('insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, $3), ($1, $2, $4)',
    [ptzRole, acme, 'ptz.control', 'live.view']);
  const userGrant = (await one(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, camera_id,
      role_id, created_by) values ($1, 'user', $2, 'camera', $3, $4, $5) returning id`,
  [acme, view, camera, ptzRole, own])).id;
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_org_id, resource_type, site_id, role_id,
      created_by, ip_allow, playback_max_days) values ($1, 'org', $2, 'site', $3, $4, $5, '{203.0.113.0/24}', 7)`,
  [acme, partner, site, await roleId('viewer'), own]);
  return { acme, partner, site, recorder, camera, own, view, out, ptzRole, userGrant };
}

before(async () => {
  t = await openTestDb();
  w = await seedWorld();
});
after(async () => { await t?.close(); });

const cam = () => ({ type: 'camera', orgId: w.acme, recorderId: 'a1b2c3d4', cameraNo: 1 });
const ctx = (extra = {}) => ({ now: NOW, ip: '203.0.113.9', ...extra });
const outcome = (d) => (d.allow ? 'ALLOW' : d.code);

test('readSnapshot: membership, a custom-role user grant and an org grant, from the real tables', async () => {
  const viewer = await loadSnapshot(policyDb(), { orgId: w.acme, userId: w.view, now: NOW });
  const p = { kind: 'user', userId: w.view, authAt: NOW };
  assert.equal(outcome(can(p, 'live.view', cam(), ctx(), viewer.snapshot)), 'ALLOW', 'the viewer role');
  assert.equal(outcome(can(p, 'ptz.control', cam(), ctx(), viewer.snapshot)), 'ALLOW', 'the custom-role grant');
  assert.deepEqual(viewer.snapshot.tree.sites.map((x) => x.timeZone), ['Asia/Kolkata'], 'each site\'s time zone (the column default)');
  assert.equal(outcome(can(p, 'settings.write', { type: 'recorder', orgId: w.acme, recorderId: w.recorder }, ctx(),
    viewer.snapshot)), 'PERMISSION_DENIED');

  const outsider = await loadSnapshot(policyDb(), { orgId: w.acme, userId: w.out, now: NOW });
  const o = { kind: 'user', userId: w.out, authAt: NOW };
  const d = can(o, 'playback.view', cam(), ctx(), outsider.snapshot);
  assert.equal(outcome(d), 'ALLOW', 'org grant: viewer ∩ the partner Owner role');
  assert.equal(d.obligations.playbackFrom, NOW - 7 * 86400e3, 'the grant caps playback');
  assert.equal(can(o, 'live.view', cam(), ctx({ ip: '198.51.100.1' }), outsider.snapshot).code, 'IP_NOT_ALLOWED');
  assert.equal(outcome(can(o, 'ptz.control', cam(), ctx(), outsider.snapshot)), 'PERMISSION_DENIED');
  assert.deepEqual(Object.keys(outsider.versions.orgs).sort(), [w.acme, w.partner].sort(),
    'the subject org is part of the snapshot\'s versions');

  const none = await loadSnapshot(policyDb(), { orgId: w.acme, userId: null, now: NOW });
  assert.equal(none.snapshot.membership, null);
  assert.equal(none.versions.user, null);
  await assert.rejects(loadSnapshot(policyDb(), { orgId: '00000000-0000-7000-8000-000000000000', userId: null,
    now: NOW }), /org not found/);
});

test('readVersions: one query, equal to what the loader recorded', async () => {
  const built = await loadSnapshot(policyDb(), { orgId: w.acme, userId: w.out, now: NOW });
  const current = await fetchVersions(policyDb(), Object.keys(built.versions.orgs), w.out);
  assert.deepEqual(current, built.versions);
  let queries = 0;
  await policyDb().system('policy-load', async (q) => {
    const counted = { query: (...a) => { queries += 1; return q.query(...a); } };
    const { readVersions } = await import('../src/policy/snapshot.js');
    await readVersions(counted, [w.acme, w.partner], w.out);
  });
  assert.equal(queries, 1);
});

test('cache over the real database: every bump trigger is seen on the next request', async () => {
  const db = policyDb();
  const cache = createSnapshotCache({ load: (i) => loadSnapshot(db, i), fetchVersions: (ids, uid) => fetchVersions(db, ids, uid),
    clock: () => NOW });
  const ask = async (userId, perm, extraCtx) => {
    const snap = await cache.get({ principalKey: `user:${userId}`, orgId: w.acme, userId });
    return outcome(can({ kind: 'user', userId, authAt: NOW }, perm, cam(), ctx(extraCtx), snap));
  };
  const change = (sql, params) => t.admin.query(sql, params);

  assert.equal(await ask(w.view, 'ptz.control'), 'ALLOW');
  await change('update app.grants set revoked_at = now() where id = $1', [w.userGrant]);
  assert.equal(await ask(w.view, 'ptz.control'), 'PERMISSION_DENIED', 'revoked grant');
  await change('update app.grants set revoked_at = null where id = $1', [w.userGrant]);
  assert.equal(await ask(w.view, 'ptz.control'), 'ALLOW', 'grant back');

  await change(`delete from app.role_permissions where role_id = $1 and permission = 'ptz.control'`, [w.ptzRole]);
  assert.equal(await ask(w.view, 'ptz.control'), 'PERMISSION_DENIED', 'role edited');
  await change(`insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'ptz.control')`,
    [w.ptzRole, w.acme]);
  assert.equal(await ask(w.view, 'ptz.control'), 'ALLOW', 'role restored');

  await change(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
    values ($1, 'live.ptz', false, 'test override', $2)`, [w.acme, w.own]);
  assert.equal(await ask(w.view, 'ptz.control'), 'NOT_IN_PLAN', 'override');
  await change('delete from app.org_feature_overrides where org_id = $1', [w.acme]);
  assert.equal(await ask(w.view, 'ptz.control'), 'ALLOW', 'override removed');

  await change(`update app.orgs set plan_key = 'free' where id = $1`, [w.acme]);
  assert.equal(await ask(w.view, 'ptz.control'), 'NOT_IN_PLAN', 'plan changed (no trigger: the version key has the plan)');
  await change(`update app.orgs set plan_key = 'business' where id = $1`, [w.acme]);
  assert.equal(await ask(w.view, 'ptz.control'), 'ALLOW');

  // The platform console (T4.3) bumps platform_state with the switch; no trigger does that yet.
  await change(`insert into app.platform_switches (feature_key, enabled, reason, changed_by) values ('live.ptz', false,
    'test kill switch', $1)`, [w.own]);
  await change('update app.platform_state set version = version + 1');
  assert.equal(await ask(w.view, 'ptz.control'), 'FEATURE_DISABLED_PLATFORM', 'kill switch');
  await change(`delete from app.platform_switches where feature_key = 'live.ptz'`);
  await change('update app.platform_state set version = version + 1');

  await change(`update app.memberships set status = 'suspended' where org_id = $1 and user_id = $2`, [w.acme, w.view]);
  // A suspended member keeps nothing here: their role is gone, and so is their own grant (review 2026-12-22).
  assert.equal(await ask(w.view, 'live.view'), 'NOT_FOUND', 'membership suspended: the grant is gone too');
  assert.equal(await ask(w.view, 'playback.view'), 'NOT_FOUND', 'membership suspended: its role is gone');
  await change(`update app.memberships set status = 'active' where org_id = $1 and user_id = $2`, [w.acme, w.view]);
  assert.equal(await ask(w.view, 'live.view'), 'ALLOW', 'active again');

  await change(`update app.orgs set status = 'suspended' where id = $1`, [w.acme]);
  assert.equal(await ask(w.view, 'live.view'), 'ORG_SUSPENDED', 'org status (no trigger: the version key has it)');

  await change(`update app.users set security_version = security_version + 1 where id = $1`, [w.view]);
  const before = cache.size;
  await ask(w.view, 'live.view');
  assert.equal(cache.size, before, 'rebuilt in place on a security version change');
});
