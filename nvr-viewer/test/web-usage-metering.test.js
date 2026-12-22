// Metered limits on saved video (spec §6.3, T4.2) in Postgres mode: the clip and evidence routes check
// export minutes and storage before they start, and count what was saved and deleted. Signed-in users on
// PGlite behind the real access layer; ffmpeg, the recorder and go2rtc are fakes (nothing leaves the process).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { seedSite, seedRecorder, seedCamera } from './helpers/db-seed.js';
import { clipRoutes } from '../src/web/clip-routes.js';
import { evidenceRoutes } from '../src/web/evidence-routes.js';
import { createEvidencePacks } from '../src/evidence/packs.js';
import { createUsageMeter } from '../src/tenancy/usage-meter.js';
import { currentScope, runInScope } from '../src/web/request-scope.js';
import { legacySnapshot } from '../src/web/legacy-snapshot.js';
import { monthKey } from '../src/tenancy/usage.js';

const NVR = 'aaaa0001';
const NVR_RECORD = Object.freeze({ id: NVR, name: 'Shop', vendor: 'hikvision', host: '10.20.30.40' });
const EXPORT = Object.freeze({ camera: 1, start: '2026-12-22T10:00:00', end: '2026-12-22T10:10:00' });
const clipId = (n) => `rec_${NVR}_1_20261222T1000${String(n).padStart(2, '0')}_abcdef`;

let app; let org; let ownerC; let dir; let evidence;
const started = [];
/** id -> the saved video, as the fake ffmpeg jobs keep it */
const saved = new Map();

/** Fake ffmpeg jobs: start() keeps its options; the test ends the job with finish(). */
const clips = {
  available: async () => ({ available: true }),
  running: () => [],
  list: async () => [...saved.values()],
  start: async (opts) => {
    const clip = { id: clipId(started.length), kind: opts.kind, nvrId: opts.nvrId, source: opts.source, state: 'recording', size: 0 };
    started.push({ opts, clip });
    saved.set(clip.id, clip);
    return clip;
  },
  status: async (id) => saved.get(id) ?? null,
  file: async (id) => (saved.get(id)?.path ? { path: saved.get(id).path, size: saved.get(id).size } : null),
  remove: async (id) => saved.delete(id),
};
/** The job ffmpeg ran for start #n ends with a file of `size` bytes holding `secs` seconds. */
async function finish(n, { size, secs }) {
  const { opts, clip } = started[n];
  const file = path.join(dir, `${clip.id}.mp4`);
  await writeFile(file, Buffer.alloc(16));
  const done = { ...clip, state: 'done', size, receivedSecs: secs, path: file };
  saved.set(clip.id, done);
  await opts.onEnd?.(done);
}

function routes({ t }) {
  const meter = createUsageMeter({ db: t.db, current: currentScope });
  const service = { playbackSource: async () => 'rtsp://127.0.0.1:1/never-dialled', endPlayback: () => {} };
  const playback = { open: async () => true, close: async () => true };
  const store = { get: async (id) => (id === NVR ? NVR_RECORD : null) };
  const packs = { current: null };
  evidence = packs;
  return [
    ...clipRoutes({ store, service, clips, ensureStream: async () => true, playback, meter }),
    ...evidenceRoutes({ store, packs: new Proxy({}, { get: (_, k) => packs.current[k] }) }),
  ];
}

const counter = async (metric, period) => Number((await app.t.admin.query(
  'select value from app.usage_counters where org_id = $1 and metric = $2 and period = $3', [org, metric, period],
)).rows[0]?.value ?? 0);
const setCounter = (metric, period, value) => app.t.admin.query(`insert into app.usage_counters (org_id, metric, period, value)
  values ($1, $2, $3, $4) on conflict (org_id, metric, period) do update set value = excluded.value`, [org, metric, period, value]);
const MONTH = monthKey(Date.now());

before(async () => {
  app = await openIdentityApp({ extraRoutes: routes });
  await app.addUser('owner@home.test', { member: true });
  org = (await app.t.admin.query("select id from app.orgs where slug = 'home'")).rows[0].id;
  // Business (with evidence packs): 1200 export minutes a month, 100 GB of storage.
  await app.t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [org]);
  const recorder = await seedRecorder(app.t.admin, org, await seedSite(app.t.admin, org), { publicId: NVR });
  await seedCamera(app.t.admin, org, recorder, 1);
  dir = await mkdtemp(path.join(tmpdir(), 'nvr-usage-'));
  evidence.current = await createEvidencePacks({
    dir, clips, notes: { read: async () => null }, ffmpegBin: 'ffmpeg', fontFile: null, appVersion: 'test',
    records: { loadAll: async () => [], save: async () => {}, remove: async () => {} },
    meter: createUsageMeter({ db: app.t.db, current: currentScope }), statfsFn: async () => ({ bavail: 1e12, bsize: 1 }),
  });
  const c = app.client();
  assert.equal((await c.call('POST', '/api/auth/sign-in', { email: 'owner@home.test', password: PASSWORD })).status, 200);
  // Acting in the org 'home'.
  ownerC = { call: (method, url, body) => c.call(method, url, body, { 'X-Nvr-Org': org }) };
});
after(() => app.close());

test('an export within the month\'s minutes starts; when it ends, its minutes and its bytes are counted', async () => {
  // Act
  const res = await ownerC.call('POST', `/api/nvrs/${NVR}/exports`, EXPORT);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await finish(0, { size: 2_000_000, secs: 590 });

  // Assert
  assert.equal(await counter('export_minutes', MONTH), 10, '590 s round up to 10 minutes');
  assert.equal(await counter('storage_bytes', 'all'), 2_000_000);
});

test('an export past the month\'s minutes is refused 409 LIMIT_REACHED before the recording is opened', async () => {
  // Arrange
  await setCounter('export_minutes', MONTH, 1195);
  const before = started.length;

  // Act
  const res = await ownerC.call('POST', `/api/nvrs/${NVR}/exports`, EXPORT);

  // Assert
  assert.equal(res.status, 409);
  assert.equal(res.body.code, 'LIMIT_REACHED');
  assert.equal(res.body.details?.limit ?? res.body.data?.limit ?? res.body.limit, 1200, JSON.stringify(res.body));
  assert.equal(started.length, before, 'nothing was started');
  await setCounter('export_minutes', MONTH, 0);
});

test('with the storage full, a live clip and an evidence pack are refused 409 LIMIT_REACHED', async () => {
  // Arrange
  const keep = await counter('storage_bytes', 'all');
  await setCounter('storage_bytes', 'all', 100e9);

  // Act
  const live = await ownerC.call('POST', `/api/nvrs/${NVR}/clips`, { streamId: '101' });
  const pack = await ownerC.call('POST', `/api/clips/${clipId(0)}/evidence`, { watermark: false });

  // Assert
  assert.equal(live.status, 409, JSON.stringify(live.body));
  assert.equal(live.body.code, 'LIMIT_REACHED');
  assert.equal(pack.status, 409, JSON.stringify(pack.body));
  assert.equal(pack.body.code, 'LIMIT_REACHED');
  await setCounter('storage_bytes', 'all', keep);
});

test('a finished evidence pack adds its size; deleting it gives the bytes back', async () => {
  // Arrange
  const before = await counter('storage_bytes', 'all');

  // Act
  const made = await ownerC.call('POST', `/api/clips/${clipId(0)}/evidence`, { watermark: false });
  await evidence.current.settled();
  const pack = evidence.current.status(made.body.data.id);
  const afterPack = await counter('storage_bytes', 'all');
  const packGone = await ownerC.call('DELETE', `/api/evidence/${pack.id}`);

  // Assert
  assert.equal(made.status, 202, JSON.stringify(made.body));
  assert.equal(pack.state, 'done', pack.error);
  assert.ok(pack.size > 0);
  assert.equal(afterPack, before + pack.size);
  assert.equal(packGone.status, 200);
  assert.equal(await counter('storage_bytes', 'all'), before);
});

// DELETE /api/clips/:clip is declared with exports.read (+ owner or exports.manage) and write: true, so it
// runs with a write scope and the meter gives the bytes back.
test('deleting a saved video gives its bytes back', async () => {
  // Arrange
  const before = await counter('storage_bytes', 'all');

  // Act
  const gone = await ownerC.call('DELETE', `/api/clips/${clipId(0)}`);

  // Assert
  assert.equal(gone.status, 200);
  assert.equal(await counter('storage_bytes', 'all'), before - 2_000_000);
});

test('the legacy principal (internal plan) is never limited, and a request with no write org is not metered', async () => {
  // Arrange: counters far past any plan
  const keep = [await counter('export_minutes', MONTH), await counter('storage_bytes', 'all')];
  await setCounter('export_minutes', MONTH, 1e9);
  await setCounter('storage_bytes', 'all', 1e15);
  const meter = createUsageMeter({ db: app.t.db, current: currentScope });
  const { entitlements } = legacySnapshot({ now: Date.now() });
  const scope = (writeOrgId) => ({ scope: { orgIds: [org], writeOrgId, userId: null, requestId: 'test' }, entitlements });

  // Act / Assert
  await runInScope(scope(org), async () => {
    const bound = meter.bind();
    (await bound.reserve({ seconds: 3600, bytes: 1e12 })).release();
  });
  assert.equal(runInScope(scope(null), () => meter.bind()), null);
  assert.equal(meter.bind(), null, 'outside a request');
  await setCounter('export_minutes', MONTH, keep[0]);
  await setCounter('storage_bytes', 'all', keep[1]);
});

// Review M1: a save takes its place when it is checked, so two started at once cannot both use the last minutes.
test('two exports at once with 15 minutes left: one starts, the other is refused; a failed one gives its minutes back', async () => {
  // Arrange
  const keep = [await counter('export_minutes', MONTH), await counter('storage_bytes', 'all')];
  await setCounter('export_minutes', MONTH, 1185);
  const before = started.length;

  // Act
  const both = await Promise.all([1, 2].map(() => ownerC.call('POST', `/api/nvrs/${NVR}/exports`, EXPORT)));
  const n = started.length - 1;
  await started[n].opts.onEnd({ ...started[n].clip, state: 'failed', size: 0 });
  const again = await ownerC.call('POST', `/api/nvrs/${NVR}/exports`, EXPORT);
  await finish(started.length - 1, { size: 1000, secs: 600 });

  // Assert
  assert.deepEqual(both.map((r) => r.status).sort(), [201, 409], JSON.stringify(both.map((r) => r.body)));
  assert.equal(both.find((r) => r.status === 409).body.code, 'LIMIT_REACHED');
  assert.equal(started.length, before + 2, 'the refused one opened nothing');
  assert.equal(again.status, 201, 'the failed export gave its 10 minutes back');
  assert.equal(await counter('export_minutes', MONTH), 1195, 'only the finished export is counted');
  await setCounter('export_minutes', MONTH, keep[0]);
  await setCounter('storage_bytes', 'all', keep[1]);
});
