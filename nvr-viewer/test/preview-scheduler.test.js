import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewScheduler } from '../src/previews/scheduler.js';
import { createPreviewStore } from '../src/previews/preview-store.js';
import { IsapiError } from '../src/isapi/client.js';

const quiet = { info() {}, warn() {}, error() {} };
const MIN = 60_000;
const jpeg = (tag) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.from(tag), Buffer.from([0xff, 0xd9])]);
const camera = (no, online = true) => ({ cameraNo: no, online, main: { id: `${no}01` }, sub: { id: `${no}02` } });

/** A world of recorders, a fake service and clock, and a real preview store on disk. */
async function world({ cameras = [camera(1), camera(2)], recorders = [{ id: '0a1b2c3d', name: 'Shop', updatedAt: 'v1' }], live = () => null } = {}) {
  let t = 100 * MIN;
  const calls = [];
  const state = { snapshot: async (nvr, streamId) => jpeg(`snap ${streamId}`), list: async () => cameras };
  const service = {
    listCameras: async (nvr) => { calls.push(['list', nvr.id]); return state.list(nvr); },
    getSnapshot: async (nvr, streamId, opts) => {
      calls.push(['snapshot', nvr.id, streamId]);
      assert.ok(opts?.signal, 'a snapshot can be called off');
      return state.snapshot(nvr, streamId, opts);
    },
  };
  const store = { list: () => recorders, get: (id) => recorders.find((r) => r.id === id) ?? null };
  const previews = await createPreviewStore({ dir: await mkdtemp(path.join(tmpdir(), 'sched-')) });
  const scheduler = createPreviewScheduler({
    store, service, previews, logger: quiet, now: () => t, everyMs: 3 * MIN, keepMs: 7 * 24 * 60 * MIN, maxBytes: 10_000_000,
    liveFrame: async (nvr, cam) => { const out = live(nvr, cam); if (out) calls.push(['live', nvr.id, cam.cameraNo]); return out; },
    shrink: async (buf) => buf,
  });
  return { scheduler, calls, previews, state, recorders, advance: (ms) => { t += ms; }, now: () => t };
}

test('takes one picture per camera, one at a time, from the sub stream\'s snapshot', async () => {
  const w = await world();
  await w.scheduler.tick();
  assert.deepEqual(w.calls, [['list', '0a1b2c3d'], ['snapshot', '0a1b2c3d', '102'], ['snapshot', '0a1b2c3d', '202']]);
  const entry = w.previews.nearest('0a1b2c3d', 2, w.now(), MIN);
  assert.equal(String(await w.previews.read(entry)).includes('snap 202'), true);
});

test('a camera is not asked again until its interval has passed', async () => {
  const w = await world();
  await w.scheduler.tick();
  w.calls.length = 0;
  w.advance(MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls, [], 'the camera list is cached and no picture is due');
  w.advance(2 * MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls.map((c) => c[0]), ['snapshot', 'snapshot']);
});

test('a camera that is being watched gives its picture from the live stream instead', async () => {
  const w = await world({ live: (nvr, cam) => (cam.cameraNo === 1 ? jpeg('live 1') : null) });
  await w.scheduler.tick();
  assert.deepEqual(w.calls.slice(1), [['live', '0a1b2c3d', 1], ['snapshot', '0a1b2c3d', '202']]);
});

test('offline cameras are skipped', async () => {
  const w = await world({ cameras: [camera(1, false), camera(2)] });
  await w.scheduler.tick();
  assert.deepEqual(w.calls.slice(1), [['snapshot', '0a1b2c3d', '202']]);
});

test('a rejected login stops the recorder\'s pictures until it is edited (no account lockout)', async () => {
  const w = await world();
  w.state.snapshot = async () => { throw new IsapiError('AUTH_FAILED', 'no'); };
  await w.scheduler.tick();
  assert.equal(w.calls.filter((c) => c[0] === 'snapshot').length, 1, 'stops at the first rejected login');
  w.calls.length = 0;
  w.advance(60 * MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls, [], 'not tried again');
  w.recorders[0] = { ...w.recorders[0], updatedAt: 'v2' };
  w.state.snapshot = async (nvr, id) => jpeg(id);
  await w.scheduler.tick();
  assert.ok(w.calls.some((c) => c[0] === 'snapshot'), 'tried again once the recorder was edited');
});

test('a recorder that does not answer is left alone for a while', async () => {
  const w = await world();
  w.state.list = async () => { throw new IsapiError('TIMEOUT', 'slow'); };
  await w.scheduler.tick();
  w.calls.length = 0;
  w.advance(MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls, []);
  w.advance(5 * MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls, [['list', '0a1b2c3d']]);
});

test('a camera whose picture fails waits its interval; the others still get theirs', async () => {
  const w = await world();
  w.state.snapshot = async (nvr, id) => { if (id === '102') throw new IsapiError('BAD_RESPONSE', 'x'); return jpeg(id); };
  await w.scheduler.tick();
  assert.ok(w.previews.nearest('0a1b2c3d', 2, w.now(), MIN));
  w.calls.length = 0;
  w.advance(MIN);
  await w.scheduler.tick();
  assert.deepEqual(w.calls, []);
});

test('one pass per recorder at a time, however often the clock ticks', async () => {
  const w = await world();
  let release = null;
  w.state.snapshot = () => new Promise((r) => { release = () => r(jpeg('x')); });
  const first = w.scheduler.tick();
  while (!release) await new Promise((r) => setImmediate(r));
  await w.scheduler.tick(); // the first pass is still waiting for its picture
  assert.equal(w.calls.filter((c) => c[0] === 'list').length, 1);
  assert.deepEqual(w.scheduler.status().map((s) => s.running), [true]);
  for (let i = 0; i < 2; i += 1) {
    const current = release;
    current();
    while (i === 0 && release === current) await new Promise((r) => setTimeout(r, 1));
  }
  await first;
  assert.deepEqual(w.scheduler.status().map((s) => s.running), [false]);
});

test('stop calls off the picture being taken and starts no more', async () => {
  const w = await world();
  let aborted = false;
  w.state.snapshot = (nvr, id, opts) => new Promise((resolve, reject) => {
    opts.signal.addEventListener('abort', () => { aborted = true; reject(new IsapiError('CANCELLED', 'stopped')); });
  });
  const run = w.scheduler.tick();
  while (!w.calls.some((c) => c[0] === 'snapshot')) await new Promise((r) => setTimeout(r, 1));
  w.scheduler.stop();
  await run;
  assert.equal(aborted, true);
  assert.equal(w.calls.filter((c) => c[0] === 'snapshot').length, 1);
});

test('a camera whose picture fails is logged once, not at every try', async () => {
  const lines = [];
  const w = await world();
  w.state.snapshot = async (nvr, id) => { if (id === '102') throw new IsapiError('BAD_RESPONSE', 'broken picture'); return jpeg(id); };
  const { createPreviewScheduler: make } = await import('../src/previews/scheduler.js');
  const scheduler = make({
    store: { list: () => w.recorders, get: (id) => w.recorders.find((r) => r.id === id) },
    service: { listCameras: async () => [camera(1)], getSnapshot: (n, id, o) => w.state.snapshot(n, id, o) },
    previews: w.previews, logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error() {} },
    now: w.now, everyMs: 3 * MIN, keepMs: 7 * 24 * 60 * MIN, maxBytes: 1e7,
  });
  await scheduler.tick();
  w.advance(4 * MIN);
  await scheduler.tick();
  const about = lines.filter((l) => /camera 1/.test(l));
  assert.equal(about.length, 1);
  assert.match(about[0], /Shop.*camera 1.*broken picture/);
});

test('recorders whose pictures would cost a stream (CP Plus private video) get pictures only while watched', async () => {
  const w = await world({ live: (nvr, cam) => (cam.cameraNo === 2 ? jpeg('live 2') : null) });
  const { createPreviewScheduler: make } = await import('../src/previews/scheduler.js');
  const calls = [];
  const scheduler = make({
    store: { list: () => w.recorders, get: (id) => w.recorders.find((r) => r.id === id) },
    service: {
      previewMode: () => 'live',
      listCameras: async () => [camera(1), camera(2)],
      getSnapshot: async () => { calls.push('snapshot'); return jpeg('x'); },
    },
    previews: w.previews, logger: quiet, now: w.now, everyMs: 3 * MIN, keepMs: 7 * 24 * 60 * MIN, maxBytes: 1e7,
    liveFrame: async (nvr, cam) => (cam.cameraNo === 2 ? jpeg('live 2') : null),
  });
  await scheduler.tick();
  assert.deepEqual(calls, [], 'no snapshot asked');
  assert.ok(w.previews.nearest('0a1b2c3d', 2, w.now(), MIN));
  assert.equal(w.previews.nearest('0a1b2c3d', 1, w.now(), MIN), null);
});

test('recorders with no pictures at all are not asked', async () => {
  const w = await world();
  const { createPreviewScheduler: make } = await import('../src/previews/scheduler.js');
  const calls = [];
  const scheduler = make({
    store: { list: () => w.recorders, get: (id) => w.recorders.find((r) => r.id === id) },
    service: { previewMode: () => 'none', listCameras: async () => { calls.push('list'); return []; }, getSnapshot: async () => jpeg('x') },
    previews: w.previews, logger: quiet, now: w.now, everyMs: 3 * MIN, keepMs: 7 * 24 * 60 * MIN, maxBytes: 1e7,
  });
  await scheduler.tick();
  assert.deepEqual(calls, []);
});
