// Moving a recorder to another org (src/repos/recorder-transfer.js, T7.7, data part) on PGlite: what moves
// with it, what the old org keeps or loses, secrets re-encrypted under the new org's key, grants and links
// in the old org removed, storage use moved, both orgs audited, and who may do it. After the move the old
// org reads none of it (row-level security), the new org reads all of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { createRecorderTransfer } from '../src/repos/recorder-transfer.js';
import { createRecordersPg } from '../src/repos/recorders.pg.js';
import { createSettingsBackupsPg } from '../src/repos/settings-backups.pg.js';
import { secretPlace, secretOf } from '../src/repos/recorder-row.js';
import { readKeyVersion } from '../src/crypto/envelope.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createAudit } from '../src/audit/audit.js';
import { openTenancyDb, makeOrg, actorFor, addMember, roleId } from './helpers/tenancy-fixture.js';
import { staff } from './helpers/policy-fixture.js';

const PUB = 'aaaa0001';
/** Every table that holds the recorder's rows, and how a row names it. */
const BY_RECORDER = Object.freeze([
  ['recorders', 'public_id', 'public'], ['cameras', 'recorder_id', 'uuid'], ['bookmarks', 'recorder_id', 'uuid'],
  ['clips', 'recorder_public_id', 'public'], ['evidence_packs', 'recorder_public_id', 'public'],
  ['settings_changes', 'recorder_id', 'uuid'], ['settings_snapshots', 'recorder_id', 'uuid'],
]);
let t; let orgKeys; let A; let B; let transfer;

/** The repositories as a request of `org` would use them. */
const scopeOf = (org) => Object.freeze({ orgIds: Object.freeze([org]), writeOrgId: org });
const recordersOf = () => createRecordersPg({ db: t.db, system: t.systemFor('src/repos/recorders.pg.js'), orgKeys });
const backupsOf = (org) => createSettingsBackupsPg({ db: t.db, orgKeys }).forScope(scopeOf(org));
const rows = async (sql, params = []) => (await t.admin.query(sql, params)).rows;

/** Org A's recorder with everything that hangs on it; org B with its own recorder. */
async function seedWorld() {
  t = await openTenancyDb();
  const masterKey = { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) };
  orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey });
  A = await makeOrg(t, 'source-org', { publicId: PUB, plan: 'integrator', kind: 'integrator' }); // integrator.transfer is an Integrator feature
  B = await makeOrg(t, 'target-org', { publicId: 'bbbb0001' });
  await t.admin.query('update app.orgs set parent_org_id = $1 where id = $2', [A.org, B.org]); // A hands it to its customer
  await t.db.system('bootstrap', async (q) => { await orgKeys.createForOrg(q, A.org); await orgKeys.createForOrg(q, B.org); });
  const blob = await orgKeys.encryptField(A.org, secretPlace(A.recorder), secretOf({ password: 'pw-123', isupKey: '' }));
  await t.admin.query(`update app.recorders set secret_ciphertext = $2, secret_key_version = $3, username = 'admin',
    live_alerts = '{"enabled":true,"types":["VMD"]}' where id = $1`, [A.recorder, blob, readKeyVersion(blob)]);
  await backupsOf(A.org).saveChange(PUB, { id: 'c-0001', fieldId: 'ddns', status: 'applied', before: '<pw>secret</pw>' });
  await backupsOf(A.org).saveSnapshot(PUB, { id: 's-0001', at: 's-0001', items: [{ path: '/ddns', doc: '<pw>x</pw>' }] });
  await seedResources();
  transfer = createRecorderTransfer({
    sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys, audit: createAudit({ db: t.db }),
  });
}

async function seedResources() {
  const viewer = await roleId(t.admin, 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type, recorder_id)
    values ($1, 'user', $2, $3, $4, 'recorder', $5)`, [A.org, A.viewer, viewer, A.owner, A.recorder]);
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type, camera_id)
    values ($1, 'user', $2, $3, $4, 'camera', $5)`, [A.org, A.operator, viewer, A.owner, A.cameras[0]]);
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type, site_id)
    values ($1, 'user', $2, $3, $4, 'site', $5)`, [A.org, A.viewer, viewer, A.owner, A.site]);
  await t.admin.query(`insert into app.bookmarks (id, org_id, recorder_id, camera_no, start_at) values ('bm-1', $1, $2, 1, now())`, [A.org, A.recorder]);
  await t.admin.query(`insert into app.clips (id, org_id, recorder_id, recorder_public_id, camera_no, kind, state, bytes)
    values ('clip-1', $1, $2, $3, 1, 'export', 'done', 1000)`, [A.org, A.recorder, PUB]);
  await t.admin.query(`insert into app.evidence_packs (id, org_id, clip_id, recorder_public_id, camera_no, state, watermark,
    exported_by_name, bytes) values ('ev_1', $1, 'clip-1', $2, 1, 'done', true, 'Owner', 500)`, [A.org, PUB]);
  await t.admin.query(`insert into app.usage_counters (org_id, metric, period, value) values ($1, 'storage_bytes', 'all', 1600),
    ($2, 'storage_bytes', 'all', 10)`, [A.org, B.org]);
  for (const [kind, col, id] of [['camera', 'camera_id', A.cameras[1]], ['clip', 'clip_id', 'clip-1'], ['evidence', 'evidence_id', 'ev_1']]) {
    await t.admin.query(`insert into app.share_links (org_id, token_hash, resource_type, ${col}, permissions, valid_until, created_by)
      values ($1, convert_to($2, 'utf8'), $3, $4, array['live.view'], now() + interval '1 day', $5)`, [A.org, `link-${kind}`, kind, id, A.owner]);
  }
  const tiles = JSON.stringify([{ nvrId: PUB, cameraNo: 1 }, { nvrId: 'cccc0001', cameraNo: 2 }, null, null]);
  await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles) values ($1, 'shop', 'Shop', 4, $2)`, [A.org, tiles]);
  await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles, owner_user_id) values ($1, 'mine', 'Mine', 4, $2, $3)`, [A.org, tiles, A.owner]);
  await t.admin.query(`insert into app.tours (org_id, slug, name, secs, steps) values ($1, 'patrol', 'Patrol', 10, $2)`,
    [A.org, JSON.stringify([{ kind: 'recorder', id: PUB }, { kind: 'view', id: 'shop' }])]);
  await t.admin.query(`insert into app.tours (org_id, slug, name, secs, steps, owner_user_id) values ($1, 'just-it', 'Just it', 10, $2, $3)`,
    [A.org, JSON.stringify([{ kind: 'recorder', id: PUB }]), A.owner]);
}

/** The owner of A, also an admin of B: recorders.manage on both sides. */
async function bothSides(principalExtra = {}) {
  await t.admin.query(`insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3) on conflict do nothing`,
    [B.org, A.owner, await roleId(t.admin, 'admin')]);
  const actor = await actorFor(t, A.org, A.owner);
  const target = await actorFor(t, B.org, A.owner);
  return { ...actor, principal: { ...actor.principal, ...principalExtra }, targetSnapshot: target.snapshot };
}
const move = (actor, extra = {}) => transfer.transferRecorder({ recorderId: PUB, toOrgId: B.org, toSiteId: B.site, actor, ...extra });
const count = async (table, org) => Number((await rows(`select count(*) as n from app.${table} where org_id = $1`, [org]))[0].n);

before(seedWorld);
after(() => t?.close());

test('someone without recorders.manage in the target org (and not staff, nor managing customers) cannot move it', async () => {
  // Arrange: an Installer of A (recorders.manage, no customers.manage) with no membership in B
  const installer = await addMember(t.admin, A.org, 'installer@source-org.test', 'installer');
  const actor = { ...(await actorFor(t, A.org, installer)), targetSnapshot: (await actorFor(t, B.org, installer)).snapshot };

  // Act
  const err = await move(actor).catch((e) => e);

  // Assert
  assert.ok(['NOT_FOUND', 'PERMISSION_DENIED'].includes(err.code), err.message);
  assert.equal((await rows('select org_id from app.recorders where public_id = $1', [PUB]))[0].org_id, A.org);
});

test('someone without recorders.manage in the source org cannot move it', async () => {
  const actor = { ...(await actorFor(t, A.org, A.viewer)), targetSnapshot: (await actorFor(t, B.org, A.viewer)).snapshot };
  const err = await move(actor).catch((e) => e);
  assert.ok(['NOT_FOUND', 'PERMISSION_DENIED'].includes(err.code), err.message);
});

test('without integrator.transfer in the source org\'s plan the move is refused NOT_IN_PLAN (403)', async () => {
  // Arrange: A on the business plan, which has no recorder transfer
  await t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [A.org]);
  try {
    // Act
    const err = await move(await bothSides()).catch((e) => e);

    // Assert
    assert.equal(err.code, 'NOT_IN_PLAN');
    assert.equal(err.status, 403);
    assert.equal((await rows('select org_id from app.recorders where public_id = $1', [PUB]))[0].org_id, A.org);
  } finally {
    await t.admin.query("update app.orgs set plan_key = 'integrator' where id = $1", [A.org]);
  }
});

test('the target org\'s recorder limit is checked: a full org refuses LIMIT_REACHED and nothing moves', async () => {
  // Arrange: B is on the free plan (1 recorder) and already has one
  await t.admin.query("update app.orgs set plan_key = 'free' where id = $1", [B.org]);
  try {
    // Act
    const err = await move(await bothSides()).catch((e) => e);

    // Assert
    assert.equal(err.code, 'LIMIT_REACHED');
    assert.deepEqual({ ...err.details }, { limit: 1, used: 1 });
    assert.equal(await count('cameras', B.org), 2);
  } finally {
    await t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [B.org]);
  }
});

test('a secret changed while it was being re-encrypted refuses the move (STALE); nothing moves', async () => {
  // Arrange: the login is saved again (same password, new ciphertext) while the move re-encrypts it
  let edited = false;
  const racing = {
    ...orgKeys,
    async encryptField(org, place, value) {
      const out = await orgKeys.encryptField(org, place, value);
      if (!edited && org === B.org) {
        edited = true;
        const again = await orgKeys.encryptField(A.org, secretPlace(A.recorder), secretOf({ password: 'pw-123', isupKey: '' }));
        await t.admin.query('update app.recorders set secret_ciphertext = $2 where id = $1', [A.recorder, again]);
      }
      return out;
    },
  };
  const racy = createRecorderTransfer({ sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys: racing });

  // Act
  const err = await racy.transferRecorder({ recorderId: PUB, toOrgId: B.org, toSiteId: B.site, actor: await bothSides() }).catch((e) => e);

  // Assert
  assert.equal(err.code, 'STALE');
  assert.equal((await rows('select org_id from app.recorders where public_id = $1', [PUB]))[0].org_id, A.org);
});

test('the recorder moves with what hangs on it; the old org keeps nothing of it and reads nothing of it', async () => {
  // Act
  const result = await move(await bothSides());

  // Assert: the moved rows
  assert.equal(result.recorderId, PUB);
  assert.deepEqual({ ...result.moved }, { cameras: 2, bookmarks: 1, clips: 1, evidence: 1, settingsChanges: 1, settingsSnapshots: 1 });
  assert.deepEqual({ ...result.removed }, { grants: 2, shareLinks: 3, tours: 1 });
  const [rec] = await rows('select org_id, site_id, live_alerts from app.recorders where public_id = $1', [PUB]);
  assert.deepEqual([rec.org_id, rec.site_id, rec.live_alerts.enabled], [B.org, B.site, true]);
  for (const table of ['cameras', 'bookmarks', 'clips', 'evidence_packs', 'settings_changes', 'settings_snapshots']) {
    assert.equal(await count(table, A.org), 0, `${table} left in A`);
  }
  assert.equal(await count('cameras', B.org), 4);

  // Assert: secrets readable with B's key only
  const asB = await recordersOf().forScope(scopeOf(B.org)).get(PUB);
  assert.equal(asB.password, 'pw-123');
  assert.equal(await recordersOf().forScope(scopeOf(A.org)).get(PUB), null, 'row-level security: A no longer sees it');
  assert.equal((await backupsOf(B.org).change(PUB, 'c-0001')).before, '<pw>secret</pw>');
  assert.equal((await backupsOf(B.org).snapshot(PUB, 's-0001')).items[0].doc, '<pw>x</pw>');

  // Assert: row-level security: A, asking by the recorder's ids, reads nothing; B reads it all
  const seen = (org) => t.db.tenant(scopeOf(org), async (q) => {
    const out = {};
    for (const [table, where, id] of BY_RECORDER) {
      out[table] = Number((await q.query(`select count(*) as n from app.${table} where ${where} = $1`, [id === 'uuid' ? A.recorder : PUB])).rows[0].n);
    }
    return out;
  });
  const byA = await seen(A.org);
  assert.ok(Object.values(byA).every((n) => n === 0), JSON.stringify(byA));
  const byB = await seen(B.org);
  assert.ok(Object.values(byB).every((n) => n > 0), JSON.stringify(byB));
});

test('after the move: grants and links in the old org are gone, views and tours lost those tiles, storage and audit moved', async () => {
  // Grants on the recorder and its camera are gone; the site grant stays
  assert.deepEqual((await rows('select resource_type from app.grants where org_id = $1', [A.org])).map((r) => r.resource_type), ['site']);
  assert.equal(await count('share_links', A.org), 0);

  // Views and tours of the old org (shared and personal) lost the tiles and steps; versions moved on
  for (const slug of ['shop', 'mine']) {
    const [v] = await rows('select tiles from app.views where org_id = $1 and slug = $2', [A.org, slug]);
    assert.deepEqual(v.tiles, [null, { nvrId: 'cccc0001', cameraNo: 2 }, null, null], slug);
  }
  assert.deepEqual((await rows('select slug, steps from app.tours where org_id = $1', [A.org])).map((r) => [r.slug, r.steps]),
    [['patrol', [{ kind: 'view', id: 'shop' }]]], 'a tour left with no steps is removed');
  const versions = await rows('select list, version from app.org_list_versions where org_id = $1 order by list', [A.org]);
  assert.deepEqual(versions.map((r) => [r.list, Number(r.version)]), [['tours', 2], ['views', 2]]);

  // Storage use moved with the clip and the pack (1000 + 500 bytes)
  const storage = await rows("select org_id, value from app.usage_counters where metric = 'storage_bytes' order by value");
  assert.deepEqual(storage.map((r) => [r.org_id, Number(r.value)]), [[A.org, 100], [B.org, 1510]]);

  // Both orgs have the audit row
  const audited = await rows("select org_id, resource_id, details from app.audit_events where action = 'recorder.transfer'");
  assert.deepEqual(audited.map((r) => r.org_id).sort(), [A.org, B.org].sort());
  assert.ok(audited.every((r) => r.resource_id === PUB));
});

test('platform staff with platform.orgs.manage may be the target side, with no plan feature needed; it can come back', async () => {
  // Arrange: an admin of B (not a member of A) who is also platform staff moves it back to A
  await addMember(t.admin, B.org, 'staffer@platform.test', 'admin');
  const [{ id: staffer }] = await rows("select id from app.users where email = 'staffer@platform.test'");
  const actor = await actorFor(t, B.org, staffer);
  const withStaff = { ...actor, principal: { ...actor.principal, amr: ['pwd', 'otp'], staff: staff('super_admin') }, targetSnapshot: (await actorFor(t, A.org, staffer)).snapshot };

  // Act
  const back = await transfer.transferRecorder({ recorderId: PUB, toOrgId: A.org, toSiteId: A.site, actor: withStaff });

  // Assert
  assert.equal(back.toOrgId, A.org);
  assert.equal((await recordersOf().forScope(scopeOf(A.org)).get(PUB)).password, 'pw-123');
});

test('a site of another org, the same org, or an unknown recorder are refused', async () => {
  const actor = await bothSides();
  assert.equal((await move(actor, { toSiteId: A.site }).catch((e) => e)).code, 'NOT_FOUND', 'a site of another org');
  const same = await transfer.transferRecorder({ recorderId: PUB, toOrgId: A.org, toSiteId: A.site, actor }).catch((e) => e);
  assert.equal(same.code, 'VALIDATION');
  assert.equal((await transfer.transferRecorder({ recorderId: 'ffffffff', toOrgId: B.org, toSiteId: B.site, actor }).catch((e) => e)).code, 'NOT_FOUND');
});
