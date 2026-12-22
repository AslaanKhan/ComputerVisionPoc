// Migration 0011 (for the Postgres repositories): recorders.updated_at moves only when the repository
// sets it; recorder updates bump policy_version only when the site or org changes; revoking a
// cross-org grant bumps the subject org too; clips.started_at and evidence_packs.detail exist. Also 0012:
// clips.contained_secs holds tenths of a second; 0013: settings ids are unique per recorder; 0016:
// support_sessions.via, and nvr_system may delete support sessions; 0018: display names up to 100.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTestDb } from './helpers/test-db.js';
import {
  seedCatalogue, seedOrg, seedSite, seedUser, seedPermissions, seedRole, seedRecorder, seedCamera, policyVersion,
} from './helpers/db-seed.js';

let t; let viewer;
let n = 0;
const pid = () => (0xd0000000 + (n += 1)).toString(16);

before(async () => {
  t = await openTestDb();
  await seedCatalogue(t.admin);
  await seedPermissions(t.admin);
  viewer = await seedRole(t.admin, { key: 'viewer', name: 'Viewer', perms: ['live.view'] });
});
after(() => t.close());

async function recorderWorld(slug) {
  const org = await seedOrg(t.admin, { slug });
  const site = await seedSite(t.admin, org);
  const recorder = await seedRecorder(t.admin, org, site, { publicId: pid() });
  return { org, site, recorder };
}

/** updated_at in microseconds, as text-free BigInt (JS Dates keep only milliseconds). */
const stampOf = async (q, id) => BigInt((await q.query(`select (extract(epoch from updated_at) * 1000000)::bigint::text us
  from app.recorders where id = $1`, [id])).rows[0].us);

test('recorders.updated_at stays put unless the repository sets it (pins, waiting certificates, live alerts)', async () => {
  const a = await recorderWorld('touch-keep');
  const stamps = await t.db.system('device-lookup', async (q) => {
    const first = await stampOf(q, a.recorder);
    await q.query("update app.recorders set tls_pin = 'pin', tls_waiting = '[{\"sha\":\"x\"}]', live_alerts = '{\"on\":true}' where id = $1", [a.recorder]);
    return [first, await stampOf(q, a.recorder)];
  });
  assert.equal(stamps[1], stamps[0]);
});

test('an edit that sets updated_at moves it forward by at least a millisecond, even twice in one transaction', async () => {
  const a = await recorderWorld('touch-edit');
  const stamps = await t.db.system('scheduler', async (q) => {
    const first = await stampOf(q, a.recorder);
    await q.query("update app.recorders set name = 'One', updated_at = now() where id = $1", [a.recorder]);
    const second = await stampOf(q, a.recorder);
    await q.query("update app.recorders set name = 'Two', updated_at = now() where id = $1", [a.recorder]);
    return [first, second, await stampOf(q, a.recorder)];
  });
  assert.ok(stamps[1] - stamps[0] >= 1000n, `${stamps[0]} -> ${stamps[1]}`);
  assert.ok(stamps[2] - stamps[1] >= 1000n, `${stamps[1]} -> ${stamps[2]}`);
  const ms = (us) => us / 1000n;
  assert.notEqual(ms(stamps[1]), ms(stamps[2]), 'JS (milliseconds) sees the change too');
});

test('recorder policy bumps: a pin or alert update leaves the version alone; a site move, insert or delete bumps it', async () => {
  const a = await recorderWorld('bump-rec');
  const step = async (sql, params) => {
    const before1 = await policyVersion(t.admin, a.org);
    await t.admin.query(sql, params);
    return (await policyVersion(t.admin, a.org)) - before1;
  };
  assert.equal(await step("update app.recorders set tls_pin = 'pinned', tls_waiting = '[]' where id = $1", [a.recorder]), 0);
  assert.equal(await step("update app.recorders set live_alerts = '{\"x\":1}', name = 'Renamed' where id = $1", [a.recorder]), 0);
  const gate = await seedSite(t.admin, a.org, 'Gate');
  assert.equal(await step('update app.recorders set site_id = $1 where id = $2', [gate, a.recorder]), 1);
  assert.equal(await step("update app.recorders set site_id = site_id, name = 'Same site' where id = $1", [a.recorder]), 0);
  const other = await recorderWorld('bump-rec-2');
  const otherBefore = await policyVersion(t.admin, other.org);
  assert.equal(await step(`insert into app.recorders (public_id, org_id, site_id, name, vendor, connection)
    values ($1, $2, $3, 'New', 'auto', 'direct')`, [pid(), a.org, a.site]), 1);
  assert.equal(await step('delete from app.recorders where id = $1', [a.recorder]), 1);
  assert.equal(await policyVersion(t.admin, other.org), otherBefore, 'another org never moves');
});

test('a cross-org grant bumps both the resource org and the subject org, on create and on revoke', async () => {
  const a = await recorderWorld('xorg-res');
  const b = await seedOrg(t.admin, { slug: 'xorg-sub' });
  const camera = await seedCamera(t.admin, a.org, a.recorder);
  const creator = await seedUser(t.admin, 'creator@xorg.test');
  const versions = async () => [await policyVersion(t.admin, a.org), await policyVersion(t.admin, b)];
  const start = await versions();
  const { rows: [{ id }] } = await t.admin.query(`insert into app.grants (org_id, subject_type, subject_org_id, role_id,
    created_by, resource_type, camera_id) values ($1, 'org', $2, $3, $4, 'camera', $5) returning id`, [a.org, b, viewer, creator, camera]);
  const created = await versions();
  assert.deepEqual(created, [start[0] + 1, start[1] + 1]);
  await t.db.tenant({ orgIds: [a.org], writeOrgId: a.org }, (q) =>
    q.query('update app.grants set revoked_at = now(), revoked_by = $1 where id = $2', [creator, id]));
  assert.deepEqual(await versions(), [created[0] + 1, created[1] + 1]);
});

test('clips.started_at and evidence_packs.detail exist, and nvr_app can write them in its own org', async () => {
  const a = await recorderWorld('repo-fields');
  await t.db.tenant({ orgIds: [a.org], writeOrgId: a.org }, async (q) => {
    await q.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, started_at)
      values ('clip-rf', $1, $2, 'd0000001', 1, 'export', 'done', '2026-12-22T10:00:00Z')`, [a.org, a.recorder]);
    await q.query(`insert into app.evidence_packs (id, org_id, clip_id, recorder_public_id, camera_no, state, watermark,
      exported_by_name) values ('ev_rf', $1, 'clip-rf', 'd0000001', 1, 'running', true, 'Owner')`, [a.org]);
    await q.query(`update app.evidence_packs set detail = $1 where id = 'ev_rf'`,
      [JSON.stringify({ stamp: 's', files: [{ name: 'clip.mp4', role: 'video', size: 10, sha256: 'ab' }] })]);
  });
  const { rows: [row] } = await t.admin.query(`select c.started_at, e.detail from app.clips c
    join app.evidence_packs e on e.clip_id = c.id where c.id = 'clip-rf'`);
  assert.equal(row.started_at.toISOString(), '2026-12-22T10:00:00.000Z');
  assert.equal(row.detail.files[0].role, 'video');
  const { rows: [plain] } = await t.admin.query(`insert into app.evidence_packs (id, org_id, recorder_public_id, camera_no, state,
    watermark, exported_by_name) values ('ev_plain', $1, 'd0000001', 1, 'done', false, 'Owner') returning detail`, [a.org]);
  assert.deepEqual(plain.detail, {});
});

test('sites bump on insert, delete and an org move only; a rename or new timezone does not', async () => {
  const org = await seedOrg(t.admin, { slug: 'bump-site' });
  const step = async (sql, params) => {
    const before1 = await policyVersion(t.admin, org);
    await t.admin.query(sql, params);
    return (await policyVersion(t.admin, org)) - before1;
  };
  assert.equal(await step("insert into app.sites (org_id, name) values ($1, 'Yard')", [org]), 1);
  assert.equal(await step("update app.sites set name = 'Back yard', timezone = 'UTC' where org_id = $1", [org]), 0);
  assert.equal(await step('delete from app.sites where org_id = $1', [org]), 1);
});

test('cameras bump when listed for the first time or removed; the sync\'s upsert of known cameras does not', async () => {
  const a = await recorderWorld('bump-cam');
  const upsert = (nos) => t.db.system('device-lookup', (q) => q.query(`insert into app.cameras (org_id, recorder_id, camera_no, name)
    select $1, $2, n, 'Camera ' || n from unnest($3::int[]) n
    on conflict (recorder_id, camera_no) do update set name = excluded.name, present = true, last_seen_at = now()`,
  [a.org, a.recorder, nos]));
  const delta = async (fn) => {
    const before1 = await policyVersion(t.admin, a.org);
    await fn();
    return (await policyVersion(t.admin, a.org)) - before1;
  };
  assert.equal(await delta(() => upsert([1, 2])), 1, 'two new cameras: one bump');
  assert.equal(await delta(() => upsert([1, 2])), 0, 'the same list again: no bump');
  assert.equal(await delta(() => t.admin.query('update app.cameras set present = false, name = $2 where recorder_id = $1',
    [a.recorder, 'Gone'])), 0, 'presence and names are churn');
  assert.equal(await delta(() => upsert([1, 2, 3])), 1, 'one more camera');
  assert.equal(await delta(() => t.admin.query('delete from app.cameras where recorder_id = $1 and camera_no = 3', [a.recorder])), 1);
});

test('an org\'s plan or status change bumps its version; a rename does not', async () => {
  const org = await seedOrg(t.admin, { slug: 'bump-plan' });
  const step = async (sql) => {
    const before1 = await policyVersion(t.admin, org);
    await t.admin.query(sql, [org]);
    return (await policyVersion(t.admin, org)) - before1;
  };
  assert.equal(await step("update app.orgs set plan_key = 'business' where id = $1"), 1);
  assert.equal(await step("update app.orgs set status = 'suspended' where id = $1"), 1);
  assert.equal(await step("update app.orgs set name = 'Renamed', status = 'suspended' where id = $1"), 0);
});

test('plan features and kill switches bump platform_state, at most once per transaction', async () => {
  const platform = async () => Number((await t.admin.query('select version from app.platform_state')).rows[0].version);
  const delta = async (fn) => {
    const before1 = await platform();
    await fn();
    return (await platform()) - before1;
  };
  const sys = (fn) => t.db.system('platform-console', fn);
  assert.equal(await delta(() => sys((q) => q.query(`insert into app.plan_features (plan_key, feature_key, enabled)
    values ('free', 'live.view', true)`))), 1);
  assert.equal(await delta(() => sys((q) => q.query("update app.plan_features set enabled = false where plan_key = 'free'"))), 1);
  assert.equal(await delta(() => sys((q) => q.query("update app.plan_features set enabled = false where plan_key = 'nope'"))), 0,
    'a statement that touches no row changes nothing');
  const switchedBy = await seedUser(t.admin, 'ops@platform.test');
  assert.equal(await delta(() => sys((q) => q.query(`insert into app.platform_switches (feature_key, enabled, reason, changed_by)
    values ('live.view', false, 'incident 42', $1)`, [switchedBy]))), 1);
  assert.equal(await delta(() => sys(async (q) => {
    await q.query("update app.platform_switches set enabled = true where feature_key = 'live.view'");
    await q.query("delete from app.plan_features where plan_key = 'free'");
    await q.query('update app.platform_state set version = version + 1'); // the catalogue sync's own bump
  })), 1, 'three changes in one transaction: one bump');
  assert.equal(await delta(() => sys((q) => q.query('delete from app.platform_switches'))), 1);
});

test('0012: clips.contained_secs keeps tenths of a second (export notes hold e.g. 12.3)', async () => {
  const a = await recorderWorld('clip-tenths');
  await t.db.tenant({ orgIds: [a.org], writeOrgId: a.org }, (q) =>
    q.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, contained_secs)
      values ('clip-tenths', $1, $2, 'd0000001', 1, 'export', 'done', 12.3)`, [a.org, a.recorder]));
  const { rows: [row] } = await t.admin.query(`select contained_secs from app.clips where id = 'clip-tenths'`);
  assert.equal(Number(row.contained_secs), 12.3);
  const { rows: [col] } = await t.admin.query(`select numeric_precision, numeric_scale from information_schema.columns
    where table_schema = 'app' and table_name = 'clips' and column_name = 'contained_secs'`);
  assert.deepEqual([col.numeric_precision, col.numeric_scale], [9, 1]);
});

test('0013: settings change and snapshot ids are unique per recorder, not globally', async () => {
  const a = await recorderWorld('settings-keys-a');
  const second = await seedRecorder(t.admin, a.org, a.site, { publicId: pid() });
  const b = await recorderWorld('settings-keys-b');
  const write = (org, recorder) => t.db.tenant({ orgIds: [org], writeOrgId: org }, async (q) => {
    await q.query(`insert into app.settings_changes (id, org_id, recorder_id, part_key, state, record_ciphertext, created_at)
      values ('chg-1', $1, $2, 'network', 'applied', '\\x00', now())`, [org, recorder]);
    await q.query(`insert into app.settings_snapshots (id, org_id, recorder_id, document_ciphertext, created_at)
      values ('snap-1', $1, $2, '\\x00', now())`, [org, recorder]);
  });
  await write(a.org, a.recorder);
  await write(a.org, second);   // the same ids under a second recorder of the same org
  await write(b.org, b.recorder); // and under a recorder of another org
  const { rows } = await t.admin.query(`select (select count(*)::int from app.settings_changes where id = 'chg-1') c,
    (select count(*)::int from app.settings_snapshots where id = 'snap-1') s`);
  assert.deepEqual(rows[0], { c: 3, s: 3 });
  // Still unique within one recorder.
  await assert.rejects(write(a.org, a.recorder), (err) => err.code === '23505');
});

test('0016: a support session says how it was reached, and nvr_system may delete support sessions', async () => {
  const col = (await t.admin.query(`select column_default, is_nullable from information_schema.columns
    where table_schema = 'app' and table_name = 'support_sessions' and column_name = 'via'`)).rows[0];
  assert.ok(col, 'support_sessions.via exists');
  assert.equal(col.is_nullable, 'NO');
  assert.match(col.column_default, /'platform'/);
  const checks = (await t.admin.query(`select pg_get_constraintdef(oid) d from pg_constraint
    where conrelid = 'app.support_sessions'::regclass and contype = 'c'`)).rows.map((r) => r.d).join(' ');
  assert.match(checks, /via.*'platform'.*'integrator'/s);
  const can = (await t.admin.query("select has_table_privilege('nvr_system', 'app.support_sessions', 'DELETE') ok")).rows[0].ok;
  assert.equal(can, true);
});

test('0018: a display name holds 1-100 characters', async () => {
  const add = (name) => t.admin.query('insert into app.users (email, display_name) values ($1, $2)', [`n${name.length}@names.test`, name]);
  await add('x'.repeat(100));
  await assert.rejects(add('y'.repeat(101)), /check constraint/);
  await assert.rejects(add(''), /check constraint/);
});
