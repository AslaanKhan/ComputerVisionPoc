// Background writes in Postgres mode: Auto Connect, the camera book and the startup work run with no
// request, so no tenant scope. Their writes go through the roots' narrow system methods (device-lookup),
// into the org that owns the recorder; anything else still needs a request. Two orgs on PGlite, the
// Postgres stack as server.js builds it, and a fake CP Plus recorder dialling in on loopback (no real device).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { createDialInRecorder } from './helpers/cpplus-dialin-mock.js';
import { MOCK_PIN } from './helpers/cpplus-mock.js';
import { UNLIMITED } from './helpers/pg-repos.js';
import { CONFIG } from '../src/config.js';
import { CAPABILITY_MODULES, startupScopes } from '../src/server.js';
import { createPostgresStack } from '../src/compose/postgres-stack.js';
import { withCameraBook } from '../src/compose/camera-book.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createPasswordHasher } from '../src/identity/passwords.js';
import { syncCatalogue } from '../src/policy/sync.js';
import { runInScope } from '../src/web/request-scope.js';
import { createAutoConnectServer } from '../src/cpplus/autoconnect.js';
import { createCpplusManager } from '../src/cpplus/manager.js';
import { createEvidencePacks } from '../src/evidence/packs.js';
import { currentScope } from '../src/web/request-scope.js';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const silent = { info() {}, warn() {}, error() {} };
const REMOTE = Object.freeze({ name: 'Warehouse', vendor: 'cpplus', host: '', registrationId: 'NVR001', username: 'u', password: 'not-a-real-password' });
const LOCAL = Object.freeze({ name: 'Shop', vendor: 'hikvision', host: '10.20.30.40', username: 'admin', password: 'pw' });
const CAMERAS = Object.freeze([{ cameraNo: 1, name: 'Gate' }, { cameraNo: 2, name: 'Yard' }]);

let world; let stack; let orgA; let orgB; let remoteId; let localId;

const waitFor = async (check, ms = 15_000) => {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const scopeOf = (org) => ({ scope: Object.freeze({ orgIds: [org], writeOrgId: org, userId: null, requestId: 'test' }), entitlements: UNLIMITED });
const inOrg = (org, fn) => runInScope(scopeOf(org), fn);

before(async () => {
  const t = await openTestDb();
  await t.systemFor('src/server.js').system('policy-load', (q) => syncCatalogue(q));
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const makeOrg = (slug, kind = 'business') => t.db.system('bootstrap', async (q) => {
    const org = (await q.query('insert into app.orgs (slug, name, kind, plan_key) values ($1, $2, $3, $4) returning id', [slug, slug, kind, kind === 'platform' ? 'internal' : 'business'])).rows[0].id;
    await orgKeys.createForOrg(q, org);
    await q.query("insert into app.sites (org_id, name) values ($1, 'Main site')", [org]);
    return org;
  });
  const platform = await makeOrg('platform', 'platform');
  orgA = await makeOrg('org-a');
  orgB = await makeOrg('org-b');
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, t.systemFor(m)])));
  world = { t, caps };
  stack = createPostgresStack({
    db: t.db, caps, orgKeys, env: { NVR_APP_PUBLIC_URL: 'http://localhost:8787' }, dataDir: CONFIG.dataDir,
    platformOrgId: platform, authRequired: false, totpForPasskey: true, logger: silent, hasher: createPasswordHasher(),
  });
  localId = (await inOrg(orgA, () => stack.repos.recorders.add(LOCAL, { entitlements: UNLIMITED }))).id;
  remoteId = (await inOrg(orgB, () => stack.repos.recorders.add(REMOTE, { entitlements: UNLIMITED }))).id;
});
after(() => world.t.close());

/** Auto Connect on the stack's recorders, its sign-ins noting the cameras through the camera book. */
async function listen(t) {
  const sessions = createCpplusManager({ timeoutMs: 10_000, logger: silent });
  const service = withCameraBook({ listCameras: async () => CAMERAS }, { cameras: stack.repos.cameras, logger: silent });
  const listener = createAutoConnectServer({
    port: 0, host: '127.0.0.1', store: stack.repos.recorders, sessions, firstFrameWaitMs: 100, timeoutMs: 10_000, logger: silent,
    onSignedIn: (nvr) => service.refreshCameras(nvr),
  });
  await listener.start();
  const nvr = createDialInRecorder({ port: listener.port() });
  t.after(() => { nvr.close(); sessions.stop(); listener.stop(); });
  return { sessions, nvr };
}

const cameraRows = async () => (await world.t.admin.query(
  'select c.org_id, c.camera_no, c.name from app.cameras c join app.recorders r on r.id = c.recorder_id where r.public_id = $1 order by c.camera_no', [remoteId],
)).rows;

test('a dial-in for org B\'s recorder notes its waiting certificate in org B, with no request', async (t) => {
  // Arrange
  const { nvr } = await listen(t);

  // Act
  await nvr.register();
  await waitFor(async () => (await stack.roots.recorders.getByPublicId(remoteId)).tlsWaiting?.length > 0);

  // Assert
  const saved = await stack.roots.recorders.getByPublicId(remoteId);
  assert.equal(saved.tlsWaiting[0].fingerprint, MOCK_PIN);
  assert.equal(nvr.loginFrames(), 0, 'no login before the admin approves');
  const local = await stack.roots.recorders.getByPublicId(localId);
  assert.equal(local.tlsWaiting?.length ?? 0, 0, 'org A\'s recorder is untouched');
});

test('once org B pins the certificate, the next dial signs in and its cameras are written to org B', async (t) => {
  // Arrange: the admin of org B approves what waited (a request in org B)
  await inOrg(orgB, () => stack.repos.recorders.pinTls(remoteId, MOCK_PIN));
  const { sessions, nvr } = await listen(t);

  // Act
  await nvr.register();
  await waitFor(() => sessions.registeredSession('NVR001'));
  await waitFor(async () => (await cameraRows()).length === 2);

  // Assert
  const rows = await cameraRows();
  assert.deepEqual(rows.map((r) => [r.org_id, r.camera_no, r.name]), [[orgB, 1, 'Gate'], [orgB, 2, 'Yard']]);
});

test('outside a request only the bookkeeping writes fall back to the system methods', async () => {
  // Act / Assert: a user's change still needs a request
  await assert.rejects(async () => stack.repos.recorders.pinTls(remoteId, MOCK_PIN), /request scope/);
  await assert.rejects(async () => stack.repos.cameras.ensure(remoteId, [3]), /request scope/);
  assert.equal(await stack.repos.cameras.seen('ffffffff', CAMERAS), false, 'an unknown recorder is not written');
});

test('inside a request the camera book writes with the request\'s scope: org A cannot touch org B\'s recorder', async () => {
  // Arrange
  const service = withCameraBook({ listCameras: async () => [{ cameraNo: 7, name: 'Theirs' }] }, { cameras: stack.repos.cameras, logger: silent });

  // Act
  await inOrg(orgA, () => service.refreshCameras({ id: remoteId }));
  await new Promise((r) => setTimeout(r, 50)); // the book's write is not awaited by the list

  // Assert
  assert.equal((await cameraRows()).some((r) => r.camera_no === 7), false);
});

test('the startup work runs once per org, each in its own scope', async () => {
  // Act
  const scopes = await startupScopes(world.t.systemFor('src/server.js'), UNLIMITED);

  // Assert
  const orgs = scopes.map((s) => s.scope.writeOrgId);
  assert.ok(orgs.includes(orgA) && orgs.includes(orgB), 'every org, not just the legacy one');
  for (const s of scopes) assert.deepEqual(s.scope.orgIds, [s.scope.writeOrgId]);
});

test('evidence packs queued from two orgs are each saved in their own org, though one queue runs them', async () => {
  // Arrange: org A's pack holds the queue while org B's is asked for
  let release;
  const held = new Promise((r) => { release = r; });
  const CLIP_A = 'rec_a_1_20261222T101010'; const CLIP_B = 'rec_b_1_20261222T101011';
  const clips = {
    status: async (id) => ({ id, nvrId: id === CLIP_A ? localId : remoteId, state: 'done', kind: 'rec', size: 0, source: 1 }),
    file: async (id) => { if (id === CLIP_A) await held; return null; },
    available: async () => ({ available: false }),
  };
  const evidence = await createEvidencePacks({
    dir: await mkdtemp(path.join(tmpdir(), 'nvr-bg-ev-')), records: stack.repos.evidence, clips, notes: { read: async () => null },
    bindRecords: () => stack.roots.evidence.forScope(currentScope().scope),
    eachOrg: async (fn) => { for (const org of [orgA, orgB]) await inOrg(org, fn); },
    ffmpegBin: 'ffmpeg', fontFile: null, appVersion: 'test', logger: silent, statfsFn: async () => ({ bavail: 1e12, bsize: 1 }),
  });
  const ask = (clipId) => ({ clipId, watermark: false, exportedBy: 'someone', cameraName: '', nvr: null });

  // Act
  const a = await inOrg(orgA, () => evidence.create(ask(CLIP_A)));
  const b = await inOrg(orgB, () => evidence.create(ask(CLIP_B)));
  release();
  await evidence.settled();

  // Assert: both finished (failed: no video file), each record in its own org
  const rows = (await world.t.admin.query('select id, org_id, state from app.evidence_packs where id = any ($1::text[])', [[a.id, b.id]])).rows;
  const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
  assert.deepEqual([byId[a.id]?.org_id, byId[a.id]?.state], [orgA, 'failed']);
  assert.deepEqual([byId[b.id]?.org_id, byId[b.id]?.state], [orgB, 'failed']);
});
