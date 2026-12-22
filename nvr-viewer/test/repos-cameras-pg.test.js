// The camera rows (src/repos/cameras.pg.js) on PGlite: what a recorder lists is upserted, unlisted
// cameras are kept but not present, ensure() makes rows for cameras never listed, a read-only scope
// still records what the recorder reported (but ensure() needs the write org), an empty list marks
// nothing gone, and org A can never touch org B's cameras.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCamerasPg } from '../src/repos/cameras.pg.js';
import { openRepoWorld } from './helpers/pg-repos.js';

async function withWorld(fn) {
  const w = await openRepoWorld();
  try {
    const a = await w.makeOrg('org-a');
    const b = await w.makeOrg('org-b');
    await w.seedRecorder(a.org, a.site, 'aaaa0001');
    await w.seedRecorder(b.org, b.site, 'bbbb0001');
    await fn({ w, a, b, cameras: createCamerasPg({ db: w.t.db }) });
  } finally {
    await w.t.close();
  }
}

const policyVersion = async (w, org) => Number((await w.t.admin.query('select policy_version from app.orgs where id = $1', [org])).rows[0].policy_version);

test('a listed camera gets a row; listing again updates it; an unlisted one stays, not present', () => withWorld(async ({ w, a, cameras }) => {
  // Arrange
  const repo = cameras.forScope(w.scopeOf(a.org));

  // Act
  assert.equal(await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Yard' }, { cameraNo: 0 }]), true);
  await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Front gate' }]);

  // Assert
  const rows = await repo.list('aaaa0001');
  assert.deepEqual(rows.map((c) => [c.cameraNo, c.name, c.present]), [[1, 'Front gate', true], [2, 'Yard', false]]);
}));

test('listing the same cameras again does not bump the org\'s policy version; a new camera does', () => withWorld(async ({ w, a, cameras }) => {
  const repo = cameras.forScope(w.scopeOf(a.org));
  await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Gate' }]);
  const before = await policyVersion(w, a.org);
  await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Gate renamed' }]);
  assert.equal(await policyVersion(w, a.org), before);
  await repo.seen('aaaa0001', [{ cameraNo: 1 }, { cameraNo: 3 }]);
  assert.ok(await policyVersion(w, a.org) > before);
}));

test('ensure makes rows for cameras never listed and keeps existing ones', () => withWorld(async ({ w, a, cameras }) => {
  // Arrange
  const repo = cameras.forScope(w.scopeOf(a.org));
  await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Gate' }]);

  // Act
  const rows = await repo.ensure('aaaa0001', [1, 5, 5, 999]);

  // Assert
  assert.deepEqual(rows.map((c) => [c.cameraNo, c.name]), [[1, 'Gate'], [5, null]]);
  assert.ok(rows.every((c) => /^[0-9a-f-]{36}$/.test(c.id)));
}));

test('a read-only scope still records what the recorder listed', () => withWorld(async ({ w, a, cameras }) => {
  const reader = cameras.forScope(w.scopeOf(a.org, { readOnly: true }));
  assert.equal(await reader.seen('aaaa0001', [{ cameraNo: 4, name: 'Door' }]), true);
  assert.deepEqual((await reader.list('aaaa0001')).map((c) => c.cameraNo), [4]);
}));

test('org A cannot see, list or write the cameras of org B\'s recorder', () => withWorld(async ({ w, a, b, cameras }) => {
  // Arrange
  await cameras.forScope(w.scopeOf(b.org)).seen('bbbb0001', [{ cameraNo: 1, name: 'Theirs' }]);
  const asA = cameras.forScope(w.scopeOf(a.org));

  // Act / Assert
  assert.equal(await asA.seen('bbbb0001', [{ cameraNo: 2 }]), false);
  assert.equal(await asA.ensure('bbbb0001', [3]), null);
  assert.deepEqual([...await asA.list('bbbb0001')], []);
  const { rows } = await w.t.admin.query("select camera_no from app.cameras c join app.recorders r on r.id = c.recorder_id where r.public_id = 'bbbb0001'");
  assert.deepEqual(rows.map((r) => r.camera_no), [1]);
}));

test('an empty camera list marks nothing gone', () => withWorld(async ({ w, a, cameras }) => {
  // Arrange
  const repo = cameras.forScope(w.scopeOf(a.org));
  await repo.seen('aaaa0001', [{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Yard' }]);

  // Act
  assert.equal(await repo.seen('aaaa0001', []), true);

  // Assert
  assert.deepEqual((await repo.list('aaaa0001')).map((c) => [c.cameraNo, c.present]), [[1, true], [2, true]]);
}));

test('ensure needs a scope that may write the recorder\'s org', () => withWorld(async ({ w, a, b, cameras }) => {
  // Arrange: a scope that reads A and B but writes A only
  const reader = cameras.forScope(w.scopeOf(a.org, { readOnly: true }));
  const wide = cameras.forScope(Object.freeze({ orgIds: Object.freeze([a.org, b.org]), writeOrgId: a.org }));

  // Act / Assert
  await assert.rejects(reader.ensure('aaaa0001', [9]), /write org/);
  assert.equal(await wide.ensure('bbbb0001', [9]), null, 'B\'s recorder is visible but not writable here');
  const { rows } = await w.t.admin.query('select camera_no from app.cameras where camera_no = 9');
  assert.equal(rows.length, 0);
}));
