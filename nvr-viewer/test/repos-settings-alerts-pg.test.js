// The Postgres settings-backup and live-alert repositories on PGlite: the shared contract suites, then
// encryption at rest, org isolation and what a live-alert write must not move.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSettingsBackupsPg } from '../src/repos/settings-backups.pg.js';
import { createLiveAlertsPg } from '../src/repos/live-alerts.pg.js';
import { createRecordersPg } from '../src/repos/recorders.pg.js';
import { settingsBackupsContract } from './contracts/settings-backups.contract.js';
import { liveAlertsContract } from './contracts/live-alerts.contract.js';
import { cameraAnglesContract } from './contracts/camera-angles.contract.js';
import { createCameraAnglesPg } from '../src/repos/camera-angles.pg.js';
import { contractFactory, openRepoWorld, UNLIMITED } from './helpers/pg-repos.js';

/** The recorders the contract suites point at. */
const seed = (...ids) => async (w, a) => {
  for (const id of ids) await w.seedRecorder(a.org, a.site, id);
};

settingsBackupsContract('Postgres', contractFactory(
  (w, a) => createSettingsBackupsPg({ db: w.t.db, orgKeys: w.orgKeys }).forScope(w.scopeOf(a.org)),
  seed('ab12cd34', 'ef56ab78'),
));
liveAlertsContract('Postgres', contractFactory(
  (w, a) => createLiveAlertsPg({ db: w.t.db }).forScope(w.scopeOf(a.org)),
  seed('ab12cd34', 'ef56ab78'),
));
cameraAnglesContract('Postgres', contractFactory(
  (w, a) => createCameraAnglesPg({ db: w.t.db }).forScope(w.scopeOf(a.org)),
  seed('ab12cd34', 'ef56ab78'),
));

const SECRET = 'ddns-password-123';
const change = { id: 'id-0001', fieldId: 'ddns', status: 'applied', before: `<pw>${SECRET}</pw>` };
const snapshot = { id: 'id-0002', at: 'id-0002', items: [{ path: '/ddns', doc: `<pw>${SECRET}</pw>` }] };

/** Orgs A and B, a recorder in B with a change, a snapshot and alerts on; then fn. */
async function withTwoOrgs(fn) {
  const w = await openRepoWorld();
  try {
    const a = await w.makeOrg('org-a');
    const b = await w.makeOrg('org-b');
    await w.seedRecorder(b.org, b.site, 'bbbb0001');
    const repos = (org) => ({
      backups: createSettingsBackupsPg({ db: w.t.db, orgKeys: w.orgKeys }).forScope(w.scopeOf(org)),
      alerts: createLiveAlertsPg({ db: w.t.db }).forScope(w.scopeOf(org)),
      angles: createCameraAnglesPg({ db: w.t.db }).forScope(w.scopeOf(org)),
    });
    const theirs = repos(b.org);
    await theirs.backups.saveChange('bbbb0001', change);
    await theirs.backups.saveSnapshot('bbbb0001', snapshot);
    await theirs.alerts.set('bbbb0001', { enabled: true, types: ['VMD'], changed: [], backup: null });
    await fn({ w, a, b, mine: repos(a.org), theirs });
  } finally {
    await w.t.close();
  }
}

test('change records and snapshot documents are stored encrypted; summaries are not secret', () => withTwoOrgs(async ({ w, theirs }) => {
  // Act
  const { rows: [c] } = await w.t.admin.query('select record_ciphertext from app.settings_changes');
  const { rows: [s] } = await w.t.admin.query('select summary, document_ciphertext from app.settings_snapshots');

  // Assert
  assert.ok(!Buffer.from(c.record_ciphertext).toString('latin1').includes(SECRET));
  assert.ok(!Buffer.from(s.document_ciphertext).toString('latin1').includes(SECRET));
  assert.deepEqual(s.summary, { id: 'id-0002', at: 'id-0002', parts: 1 });
  assert.deepEqual(await theirs.backups.change('bbbb0001', 'id-0001'), change);
  assert.deepEqual(await theirs.backups.snapshot('bbbb0001', 'id-0002'), snapshot);
}));

test('a change record copied onto another row does not decrypt', () => withTwoOrgs(async ({ w, theirs }) => {
  await theirs.backups.saveChange('bbbb0001', { ...change, id: 'id-0003' });
  await w.t.admin.query(`update app.settings_changes set record_ciphertext = (select record_ciphertext from app.settings_changes where id = 'id-0001')
    where id = 'id-0003'`);
  await assert.rejects(theirs.backups.change('bbbb0001', 'id-0003'), /decryption failed/);
}));

test('org A never reads, writes or forgets org B\'s settings backups', () => withTwoOrgs(async ({ mine, theirs }) => {
  assert.deepEqual(await mine.backups.changes('bbbb0001'), []);
  assert.equal(await mine.backups.change('bbbb0001', 'id-0001'), null);
  assert.deepEqual(await mine.backups.snapshots('bbbb0001'), []);
  assert.equal(await mine.backups.snapshot('bbbb0001', 'id-0002'), null);
  await assert.rejects(mine.backups.saveChange('bbbb0001', change), /does not exist/);
  await assert.rejects(mine.backups.updateChange('bbbb0001', 'id-0001', (r) => ({ ...r, status: 'undone' })), /does not exist/);
  await mine.backups.forget('bbbb0001');
  assert.equal((await theirs.backups.changes('bbbb0001')).length, 1);
  assert.equal((await theirs.backups.change('bbbb0001', 'id-0001')).status, 'applied');
}));

test('org A never reads or changes org B\'s live alerts', () => withTwoOrgs(async ({ mine, theirs }) => {
  assert.equal((await mine.alerts.get('bbbb0001')).enabled, false);
  assert.equal((await mine.alerts.enabled()).size, 0);
  await assert.rejects(mine.alerts.set('bbbb0001', { enabled: false }), /does not exist/);
  await mine.alerts.remove('bbbb0001');
  assert.deepEqual([...(await theirs.alerts.enabled()).keys()], ['bbbb0001']);
}));

test('a live-alert write keeps the recorder\'s updatedAt', () => withTwoOrgs(async ({ w, a }) => {
  const recorders = createRecordersPg({ db: w.t.db, system: w.t.systemFor('src/repos/recorders.pg.js'), orgKeys: w.orgKeys }).forScope(w.scopeOf(a.org), { entitlements: UNLIMITED });
  const added = await recorders.add({ name: 'Shop', vendor: 'hikvision', host: '', registrationId: 'DEV-1', username: '', password: '', isupKey: 'key-12345' });
  await createLiveAlertsPg({ db: w.t.db }).forScope(w.scopeOf(a.org)).set(added.id, { enabled: true, types: ['VMD'] });
  const again = await createRecordersPg({ db: w.t.db, system: w.t.systemFor('src/repos/recorders.pg.js'), orgKeys: w.orgKeys })
    .forScope(w.scopeOf(a.org)).get(added.id);
  assert.equal(again.updatedAt, added.updatedAt);
}));

test('org A never reads or changes org B\'s other angles, and a write keeps the recorder\'s updated_at', () => withTwoOrgs(async ({ w, mine, theirs }) => {
  const updatedAt = async () => (await w.t.admin.query("select updated_at from app.recorders where public_id = 'bbbb0001'")).rows[0].updated_at;
  const before = await updatedAt();
  await theirs.angles.set('bbbb0001', [[1, 2]]);
  assert.deepEqual(await updatedAt(), before);
  assert.deepEqual([...await mine.angles.get('bbbb0001')], []);
  await assert.rejects(mine.angles.set('bbbb0001', [[3, 4]]), /does not exist/);
  await mine.angles.remove('bbbb0001');
  assert.deepEqual((await theirs.angles.get('bbbb0001')).map((p) => [...p]), [[1, 2]]);
}));

test('live alerts count as on when enabled is truthy, as the JSON file reads them', () => withTwoOrgs(async ({ w, a }) => {
  // Arrange
  await w.seedRecorder(a.org, a.site, 'aaaa0001');
  await w.seedRecorder(a.org, a.site, 'aaaa0002');
  const alerts = createLiveAlertsPg({ db: w.t.db }).forScope(w.scopeOf(a.org));
  await alerts.set('aaaa0001', { enabled: 1, types: ['VMD'] });
  await alerts.set('aaaa0002', { enabled: 0, types: ['VMD'] });

  // Act
  const on = await alerts.enabled();

  // Assert
  assert.deepEqual([...on.keys()], ['aaaa0001']);
  assert.deepEqual([...on.get('aaaa0001')], ['VMD']);
}));

test('enabledAcrossOrgs reads every org\'s switched-on alerts (the hub); it needs the system capability', () => withTwoOrgs(async ({ w, a }) => {
  // Arrange: B's recorder has alerts on (withTwoOrgs); A's gets them too
  await w.seedRecorder(a.org, a.site, 'aaaa0001');
  await createLiveAlertsPg({ db: w.t.db }).forScope(w.scopeOf(a.org)).set('aaaa0001', { enabled: true, types: ['linedetection'] });
  const root = createLiveAlertsPg({ db: w.t.db, system: w.t.systemFor('src/repos/live-alerts.pg.js') });

  // Act
  const on = await root.enabledAcrossOrgs();

  // Assert
  assert.deepEqual([...on.keys()], ['aaaa0001', 'bbbb0001']);
  assert.deepEqual([...on.get('bbbb0001')], ['VMD']);
  await assert.rejects(createLiveAlertsPg({ db: w.t.db }).enabledAcrossOrgs(), /system capability/);
}));
