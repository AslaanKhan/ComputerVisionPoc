import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createPreviewStore } from '../src/previews/preview-store.js';

const NVR = '0a1b2c3d';
const jpeg = (n = 100, fill = 1) => Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(n - 4, fill), Buffer.from([0xff, 0xd9])]);
const fresh = async () => createPreviewStore({ dir: await mkdtemp(path.join(tmpdir(), 'previews-')) });
const MIN = 60_000;

test('keeps a picture per camera and time, and finds the nearest one', async () => {
  const store = await fresh();
  await store.save(NVR, 3, 10 * MIN, jpeg(100, 1));
  await store.save(NVR, 3, 13 * MIN, jpeg(100, 2));
  await store.save(NVR, 4, 11 * MIN, jpeg(100, 3));
  const near = store.nearest(NVR, 3, 12 * MIN, 5 * MIN);
  assert.equal(near.at, 13 * MIN);
  assert.equal((await store.read(near))[5], 2);
  assert.equal(store.nearest(NVR, 3, 10 * MIN + 1000, 5 * MIN).at, 10 * MIN);
  assert.equal(store.nearest(NVR, 3, 30 * MIN, 5 * MIN), null, 'nothing within the allowed gap');
  assert.equal(store.nearest(NVR, 9, 10 * MIN, 5 * MIN), null, 'a camera without pictures');
  assert.deepEqual(store.times(NVR, 3, 0, 20 * MIN), [10 * MIN, 13 * MIN]);
  assert.deepEqual(store.usage(), { files: 3, bytes: 300 });
});

test('pictures on disk are found again after a restart', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'previews-'));
  const first = await createPreviewStore({ dir });
  await first.save(NVR, 1, 5 * MIN, jpeg());
  // Stray files are ignored, not trusted.
  await writeFile(path.join(dir, NVR, '1', 'notes.txt'), 'x');
  await mkdir(path.join(dir, '..evil'), { recursive: true }).catch(() => {});
  await mkdir(path.join(dir, 'zzzzzzzz', '1'), { recursive: true });
  await writeFile(path.join(dir, 'zzzzzzzz', '1', '123.jpg'), 'x');
  const again = await createPreviewStore({ dir });
  assert.equal(again.nearest(NVR, 1, 5 * MIN, MIN).at, 5 * MIN);
  assert.deepEqual(again.usage(), { files: 1, bytes: 100 });
});

test('only real JPEGs for valid recorders and cameras are saved', async () => {
  const store = await fresh();
  await assert.rejects(store.save(NVR, 1, MIN, Buffer.from('not a jpeg')), /JPEG/);
  await assert.rejects(store.save('../../etc', 1, MIN, jpeg()), /recorder/);
  await assert.rejects(store.save(NVR, 0, MIN, jpeg()), /camera/);
  await assert.rejects(store.save(NVR, 1, -5, jpeg()), /time/);
  await assert.rejects(store.save(NVR, 1, MIN, jpeg(600 * 1024)), /large/);
  assert.deepEqual(store.usage(), { files: 0, bytes: 0 });
});

test('pruning drops pictures older than the age limit, then the oldest until under the size cap', async () => {
  const store = await fresh();
  for (let i = 1; i <= 6; i += 1) await store.save(NVR, 1, i * MIN, jpeg(100));
  let removed = await store.prune({ now: 10 * MIN, maxAgeMs: 8 * MIN, maxBytes: 10_000 });
  assert.equal(removed, 1, 'the one from minute 1 is older than 8 minutes');
  removed = await store.prune({ now: 10 * MIN, maxAgeMs: 8 * MIN, maxBytes: 250 });
  assert.equal(removed, 3);
  assert.deepEqual(store.times(NVR, 1, 0, 20 * MIN), [5 * MIN, 6 * MIN]);
  const files = await readdir(path.join(store.dir, NVR, '1'));
  assert.equal(files.length, 2, 'the files are gone from disk too');
});

test('pruning drops every picture of a recorder that was removed', async () => {
  const store = await fresh();
  await store.save(NVR, 1, MIN, jpeg());
  await store.save('ffffffff', 1, MIN, jpeg());
  await store.prune({ now: 2 * MIN, maxAgeMs: 60 * MIN, maxBytes: 10_000, keepRecorder: (id) => id === NVR });
  assert.equal(store.nearest('ffffffff', 1, MIN, MIN), null);
  assert.ok(store.nearest(NVR, 1, MIN, MIN));
  assert.deepEqual(await readdir(store.dir), [NVR]);
});

test('half-written pictures left by a crash are removed at start', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'previews-'));
  await mkdir(path.join(dir, NVR, '1'), { recursive: true });
  await writeFile(path.join(dir, NVR, '1', '60000.jpg.part'), 'half');
  await createPreviewStore({ dir });
  assert.deepEqual(await readdir(path.join(dir, NVR, '1')), []);
});
