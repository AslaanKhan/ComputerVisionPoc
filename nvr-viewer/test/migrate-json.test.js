// T1.12: the JSON → Postgres migration (spec §5.3, §16.3). A fixture data folder with every file kind
// goes into the MoreYeahs org; the script is idempotent, verifies field by field, prints counts only,
// never a secret (not even in a mismatch), and writes the marker that JSON mode warns about.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, utimes } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { seedOrg, seedSite, seedRecorder } from './helpers/db-seed.js';
import { syncCatalogue } from '../src/policy/sync.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { runMigrateJson } from '../scripts/migrate-json-to-pg.js';
import { MARKER_NAME, warnIfMigrated } from '../src/migrate-json/marker.js';
import { legacyOverrides } from '../src/migrate-json/legacy-overrides.js';

const A = 'a1b2c3d4';
const B = 'b1b2c3d4';
const C = 'c1c2c3d4';
const SECRETS = Object.freeze(['Sekr3t-pass-A', 'Sekr3t-pass-B', 'isup-key-C', 'mail-secret-1', 'ddns-secret-2']);
const LIVE_CLIP = `live_${A}_101_20261220T101500_abc123`;
const REC_CLIP = `rec_${A}_2_20261220T090000_def456`;
const PACK = 'ev_20261220T100000_0123abcd';

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

/** A data folder as JSON mode leaves it, with every kind of file the migration reads. */
async function makeDataDir() {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-migrate-json-'));
  const put = async (rel, content) => {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), content);
  };
  await put('nvrs.json', json({ nvrs: [
    { id: A, name: 'Gate', vendor: 'hikvision', deviceKind: 'recorder', host: '192.0.2.10', httpPort: 80, rtspPort: 554,
      useHttps: false, username: 'admin', password: SECRETS[0], channels: 8, createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:00.000Z' },
    { id: B, name: 'Yard', vendor: 'cpplus', registrationId: 'REG-001', username: 'admin', password: SECRETS[1], tlsPin: 'ab:cd',
      tlsWaiting: [{ fingerprint: 'ef:01', firstSeen: '2026-12-02T00:00:00.000Z' }],
      createdAt: '2026-11-02T10:00:00.000Z', updatedAt: '2026-12-02T10:00:00.000Z' },
    { id: C, name: 'Office', vendor: 'hikvision', deviceKind: 'camera', registrationId: 'isup-office', useHttps: false,
      isupKey: SECRETS[2], createdAt: '2026-11-03T10:00:00.000Z', updatedAt: '2026-12-03T10:00:00.000Z' },
  ] }));
  await put('views.json', json({ version: 7, views: [
    { id: 'front', name: 'Front', layout: 4, tiles: [{ nvrId: A, cameraNo: 1 }, null, { nvrId: C, cameraNo: 1 }, null],
      updatedAt: '2026-12-05T08:00:00.000Z' },
    { id: 'big', name: 'Big one', layout: 4, focus: true, tiles: [{ nvrId: B, cameraNo: 2 }, null, null, null],
      updatedAt: '2026-12-06T08:00:00.000Z' },
  ] }));
  await put('tours.json', json({ version: 3, tours: [
    { id: 'night', name: 'Night', secs: 10, skipOffline: true, steps: [{ kind: 'view', id: 'front' }, { kind: 'recorder', id: A }],
      updatedAt: '2026-12-07T08:00:00.000Z' },
  ] }));
  await put('bookmarks.json', json({ bookmarks: [
    { id: 'bm0000000001', nvrId: A, cameraNo: 1, start: '2026-12-20T10:00:00', end: '2026-12-20T10:05:00', note: 'Van',
      createdAt: '2026-12-20T11:00:00.000Z', updatedAt: '2026-12-20T11:00:00.000Z' },
    { id: 'bm0000000002', nvrId: B, cameraNo: 3, start: '2026-12-20T12:00:00', end: null, note: '',
      createdAt: '2026-12-20T12:30:00.000Z', updatedAt: '2026-12-20T12:31:00.000Z' },
    { id: 'bm0000000003', nvrId: 'deadbeef', cameraNo: 1, start: '2026-12-19T12:00:00', end: null, note: 'gone recorder',
      createdAt: '2026-12-19T12:30:00.000Z', updatedAt: '2026-12-19T12:30:00.000Z' },
  ] }));
  await put(`clips/${LIVE_CLIP}.mp4`, Buffer.alloc(1000));
  await put(`clips/${REC_CLIP}.mp4`, Buffer.alloc(2500));
  await put(`evidence/export-notes/${REC_CLIP}.json`, json({ cameraNo: 2, start: '2026-12-20T09:00:00', end: '2026-12-20T09:05:00',
    recorderName: 'Gate', containedSecs: 299.5, partial: false }));
  await put(`evidence/${PACK}.json`, json({ clipId: REC_CLIP, nvrId: A, cameraNo: 2, state: 'done', step: '', watermark: true,
    exportedBy: 'Ops', createdAt: Date.parse('2026-12-20T10:00:00.000Z'), size: 4096, sha256: 'ab'.repeat(32),
    files: ['video.mp4', 'manifest.json'] }));
  await put(`settings-backups/${A}/changes.json`, json([
    { id: 'mj1abc-0002', fieldId: 'ddns', status: 'done', before: { password: SECRETS[4] } },
    { id: 'mj1abc-0001', fieldId: 'email', status: 'failed', before: { smtpPassword: SECRETS[3] } },
  ]));
  await put(`settings-backups/${A}/snapshots/mj1abc-0003.json`, json({ id: 'mj1abc-0003', at: '2026-12-10T00:00:00.000Z',
    items: [{ key: 'email', doc: { smtpPassword: SECRETS[3] } }] }));
  await put('settings-backups/deadbeef/changes.json', json([{ id: 'mj1abc-0009', fieldId: 'ntp', status: 'done' }]));
  await put('live-alerts.json', json({ [A]: { enabled: true, types: ['motion'], changed: [], backup: null } }));
  return dir;
}

/** A migrated test database, the org keys, a super admin, and the script's dependencies. */
async function openWorld() {
  const t = await openTestDb();
  await t.db.system('policy-load', (q) => syncCatalogue(q));
  const masterKey = { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) };
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey });
  const admin = (await t.admin.query(
    "insert into app.users (email, display_name, status) values ('boss@example.test', 'Boss', 'active') returning id",
  )).rows[0].id;
  await t.admin.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by)
    select $1, id, 'all', $1 from app.roles where org_id is null and scope = 'platform' and key = 'super_admin'`, [admin]);
  const deps = { sys: t.systemFor('scripts/migrate-json-to-pg.js'), db: t.db, orgKeys, env: {} };
  return { t, orgKeys, admin, deps };
}

/** Runs the script and keeps what it wrote. */
async function run(deps, argv) {
  let out = '';
  let err = '';
  const code = await runMigrateJson({ ...deps, argv, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
  return { code, out, err };
}

const noSecrets = (text) => {
  for (const secret of SECRETS) assert.ok(!text.includes(secret), 'a secret was printed');
};

const moreYeahs = async (t) => (await t.admin.query("select id, name, kind, parent_org_id from app.orgs where slug = 'moreyeahs'")).rows[0];

test('moves every file kind into MoreYeahs, verifies it, prints counts only and writes the marker', async (ctx) => {
  const dir = await makeDataDir();
  const { t, admin, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  const res = await run(deps, ['--data', dir]);
  noSecrets(res.out + res.err);
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /recorders: 3 in JSON, 3 added/);
  assert.match(res.out, /bookmarks: 3 in JSON, 2 added, 0 already there, 0 in another org, 1 left out/);
  assert.match(res.out, /Verified: identical/);

  const org = await moreYeahs(t);
  assert.equal(org.name, 'MoreYeahs');
  assert.equal(org.kind, 'business');
  assert.equal(org.parent_org_id, null);
  const count = async (table) => Number((await t.admin.query(`select count(*) n from app.${table} where org_id = $1`, [org.id])).rows[0].n);
  assert.deepEqual(
    await Promise.all(['recorders', 'views', 'tours', 'bookmarks', 'clips', 'evidence_packs', 'settings_changes', 'settings_snapshots', 'sites'].map(count)),
    [3, 2, 1, 2, 2, 1, 2, 1, 1],
  );

  // Secrets are encrypted with the org's key; no plaintext in any byte column.
  const blobs = (await t.admin.query(`select secret_ciphertext b from app.recorders where org_id = $1
    union all select record_ciphertext from app.settings_changes where org_id = $1
    union all select document_ciphertext from app.settings_snapshots where org_id = $1`, [org.id])).rows;
  for (const { b } of blobs) noSecrets(Buffer.from(b).toString('latin1'));

  // Ids, list versions, storage and the first super admin as Owner.
  const rec = (await t.admin.query('select public_id, created_at from app.recorders where org_id = $1 order by public_id', [org.id])).rows;
  assert.deepEqual(rec.map((r) => r.public_id), [A, B, C]);
  assert.equal(new Date(rec[0].created_at).toISOString(), '2026-11-01T10:00:00.000Z');
  const versions = (await t.admin.query('select list, version from app.org_list_versions where org_id = $1 order by list', [org.id])).rows;
  assert.deepEqual(versions.map((v) => [v.list, Number(v.version)]), [['tours', 3], ['views', 7]]);
  const storage = (await t.admin.query("select value from app.usage_counters where org_id = $1 and metric = 'storage_bytes'", [org.id])).rows[0];
  assert.equal(Number(storage.value), 1000 + 2500 + 4096);
  const owner = (await t.admin.query(`select r.key from app.memberships m join app.roles r on r.id = m.role_id
    where m.org_id = $1 and m.user_id = $2`, [org.id, admin])).rows[0];
  assert.equal(owner?.key, 'owner');

  // The marker: the time and the counts; the JSON files are untouched.
  const marker = JSON.parse(await readFile(path.join(dir, MARKER_NAME), 'utf8'));
  assert.equal(marker.counts.recorders.added, 3);
  assert.ok(Date.parse(marker.at));
  assert.ok(existsSync(path.join(dir, 'nvrs.json')));
});

test('a second run adds nothing and still verifies', async (ctx) => {
  const dir = await makeDataDir();
  const { t, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  assert.equal((await run(deps, ['--data', dir])).code, 0);
  const again = await run(deps, ['--data', dir]);
  assert.equal(again.code, 0, again.err);
  assert.match(again.out, /recorders: 3 in JSON, 0 added, 3 already there/);
  assert.match(again.out, /settings changes: 3 in JSON, 0 added, 2 already there, 0 in another org, 1 left out/);
  assert.match(again.out, /Verified: identical/);
  const org = await moreYeahs(t);
  const storage = (await t.admin.query("select value from app.usage_counters where org_id = $1 and metric = 'storage_bytes'", [org.id])).rows[0];
  assert.equal(Number(storage.value), 7596);
});

test('a dry run reads and counts but writes nothing', async (ctx) => {
  const dir = await makeDataDir();
  const { t, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  const res = await run(deps, ['--data', dir, '--dry-run']);
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /Dry run/);
  assert.match(res.out, /overrides from legacy settings \(would write\): none\n/);
  assert.match(res.out, /recorders: 3 in JSON/);
  assert.equal(await moreYeahs(t), undefined);
  assert.equal(existsSync(path.join(dir, MARKER_NAME)), false);
});

test('refuses while the app may be running (a fresh temp file) and on bad arguments', async (ctx) => {
  const dir = await makeDataDir();
  const { t, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  await writeFile(path.join(dir, 'nvrs.json.123.abcdef012345.tmp'), '{}');
  const busy = await run(deps, ['--data', dir]);
  assert.equal(busy.code, 1);
  assert.match(busy.err, /stop the app/i);
  assert.equal(await moreYeahs(t), undefined);

  // An old temp file (a crash long ago) does not block.
  const old = new Date(Date.now() - 3600_000);
  await utimes(path.join(dir, 'nvrs.json.123.abcdef012345.tmp'), old, old);
  assert.equal((await run(deps, ['--data', dir, '--dry-run'])).code, 0);

  assert.equal((await run(deps, [])).code, 2);
  assert.equal((await run(deps, ['--data', path.join(dir, 'nope')])).code, 2);
  assert.equal((await run(deps, ['--data', dir, '--bogus'])).code, 2);
});

test('a mismatch names the field, never the value', async (ctx) => {
  const dir = await makeDataDir();
  const { t, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  assert.equal((await run(deps, ['--data', dir])).code, 0);
  // The JSON changes after the migration: Postgres keeps what it has, and verification says where.
  const file = path.join(dir, 'nvrs.json');
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.nvrs[0].password = 'Changed-secret-9';
  data.nvrs[1].name = 'Back yard';
  await writeFile(file, json(data));
  await rm(path.join(dir, MARKER_NAME));

  const res = await run(deps, ['--data', dir]);
  assert.equal(res.code, 1);
  noSecrets(res.out + res.err);
  assert.ok(!(res.out + res.err).includes('Changed-secret-9'));
  assert.ok(!(res.out + res.err).includes('Back yard'));
  assert.match(res.err, new RegExp(`recorders ${A} password`));
  assert.match(res.err, new RegExp(`recorders ${B} name`));
  assert.equal(existsSync(path.join(dir, MARKER_NAME)), false);
});

test('a recorder id that another org holds is reported and left alone', async (ctx) => {
  const dir = await makeDataDir();
  const { t, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });

  const other = await seedOrg(t.admin, { slug: 'other-co', plan: 'free' });
  await seedRecorder(t.admin, other, await seedSite(t.admin, other), { publicId: C });
  const res = await run(deps, ['--data', dir]);
  assert.match(res.out, /recorders: 3 in JSON, 2 added, 0 already there, 1 in another org/);
  assert.equal(res.code, 1, 'the data is not identical, so the run fails');
  assert.match(res.err, new RegExp(`recorders ${C} missing`));
  const owner = (await t.admin.query('select org_id from app.recorders where public_id = $1', [C])).rows[0];
  assert.equal(owner.org_id, other);
});

test('JSON mode warns once the marker exists', async (ctx) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-marker-'));
  ctx.after(() => rm(dir, { recursive: true, force: true }));
  const warnings = [];
  const logger = { warn: (m) => warnings.push(m) };
  assert.equal(await warnIfMigrated(dir, logger), false);
  assert.deepEqual(warnings, []);
  await writeFile(path.join(dir, MARKER_NAME), json({ at: '2026-12-22T10:00:00.000Z', counts: {} }));
  assert.equal(await warnIfMigrated(dir, logger), true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2026-12-22T10:00:00.000Z/);
  assert.match(warnings[0], /Postgres/);
});

test('legacy flags that are on become MoreYeahs overrides, with what they need, never platform-only ones', () => {
  const now = Date.parse('2026-12-22T10:00:00Z');
  const all = { NVR_APP_CPPLUS_WRITES: '1', NVR_APP_LAB: '1', NVR_APP_RPC_CONSOLE: '1', NVR_APP_CPPLUS_PLAYBACK: '1' };
  assert.deepEqual(legacyOverrides({ env: all, planKey: 'enterprise', now }).map((o) => o.featureKey), ['settings.writeCpplus']);
  const free = legacyOverrides({ env: { NVR_APP_CPPLUS_WRITES: '1' }, planKey: 'free', now });
  assert.equal(free.at(-1).featureKey, 'settings.writeCpplus');
  assert.ok(free.some((o) => o.featureKey === 'settings.write'), 'a dependent switch brings what it requires');
  assert.ok(free.every((o) => o.reason === 'kept from the legacy setting NVR_APP_CPPLUS_WRITES at migration, 2026-12-22'));
  assert.deepEqual(legacyOverrides({ env: all, planKey: 'internal', now }), [], 'already on in the plan');
  assert.deepEqual(legacyOverrides({ env: { NVR_APP_CPPLUS_WRITES: 'yes' }, planKey: 'enterprise', now }), [], 'only "1" turns a flag on');
});

test('the migration keeps today\'s CP Plus writes for MoreYeahs as an override, once', async (ctx) => {
  const dir = await makeDataDir();
  const { t, admin, deps } = await openWorld();
  ctx.after(async () => { await t.close(); await rm(dir, { recursive: true, force: true }); });
  const env = { NVR_APP_CPPLUS_WRITES: '1', NVR_APP_CPPLUS_PLAYBACK: '1', NVR_APP_LAB: '1', NVR_APP_RPC_CONSOLE: '1' };

  const res = await run({ ...deps, env }, ['--data', dir]);
  assert.equal(res.code, 0, res.err);
  assert.match(res.out, /overrides from legacy settings: settings\.writeCpplus\n/);
  const org = await moreYeahs(t);
  const rows = (await t.admin.query(`select feature_key, enabled, reason, expires_at, set_by from app.org_feature_overrides
    where org_id = $1`, [org.id])).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].feature_key, 'settings.writeCpplus');
  assert.equal(rows[0].enabled, true);
  assert.match(rows[0].reason, /^kept from the legacy setting NVR_APP_CPPLUS_WRITES at migration, \d{4}-\d{2}-\d{2}$/);
  assert.equal(rows[0].expires_at, null);
  assert.equal(rows[0].set_by, admin);

  const again = await run({ ...deps, env }, ['--data', dir]);
  assert.match(again.out, /overrides from legacy settings: none\n/);
  assert.equal(Number((await t.admin.query('select count(*) n from app.org_feature_overrides where org_id = $1', [org.id])).rows[0].n), 1);
});
