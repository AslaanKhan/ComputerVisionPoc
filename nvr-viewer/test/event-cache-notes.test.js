// The events answer cache (shared by the events list and the timeline marks) and the notes kept
// for saved recordings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PAST_KEEP_MS, RECENT_KEEP_MS, createEventCache } from '../src/events/event-cache.js';
import { cleanNote, createExportNotes } from '../src/clips/export-notes.js';
import { eventRoutes } from '../src/web/event-routes.js';

const NVR = Object.freeze({ id: '1a2b3c4d', updatedAt: 't1' });
const DAY = Date.UTC(2026, 11, 21) / 1000;
const query = (over = {}) => ({ from: DAY, to: DAY + 86399, filter: 'all', cameraNos: [3], ...over });

test('a day that is over is answered from the cache for minutes; failures are not kept', async () => {
  let now = Date.parse('2026-12-23T12:00:00');
  const cache = createEventCache({ now: () => now });
  let asked = 0;
  const run = async () => { asked += 1; return { events: [asked] }; };
  assert.deepEqual(await cache.get(NVR, query(), run), { value: { events: [1] }, cached: false });
  assert.deepEqual(await cache.get(NVR, query(), run), { value: { events: [1] }, cached: true });
  await cache.get(NVR, query({ cameraNos: [4] }), run);
  await cache.get({ ...NVR, updatedAt: 't2' }, query(), run);
  assert.equal(asked, 3, 'another camera, or a changed recorder, is asked again');
  now += PAST_KEEP_MS + 1;
  await cache.get(NVR, query(), run);
  assert.equal(asked, 4);
  await assert.rejects(cache.get(NVR, query({ filter: 'motion' }), async () => { throw new Error('busy'); }));
  await cache.get(NVR, query({ filter: 'motion' }), run);
  assert.equal(asked, 5);
});

test('today is kept only briefly, as it still grows', async () => {
  const today = new Date();
  const start = Date.UTC(today.getFullYear(), today.getMonth(), today.getDate()) / 1000;
  let now = Date.now();
  const cache = createEventCache({ now: () => now });
  let asked = 0;
  const run = async () => { asked += 1; return {}; };
  await cache.get(NVR, query({ from: start, to: start + 86399 }), run);
  now += RECENT_KEEP_MS + 1;
  await cache.get(NVR, query({ from: start, to: start + 86399 }), run);
  assert.equal(asked, 2);
});

test('the events route asks the recorder once for the same day and camera', async () => {
  let searches = 0;
  const service = {
    searchEvents: async () => { searches += 1; return { events: [], truncated: false, notes: [] }; },
    recordingSupport: async () => ({ playback: true }),
  };
  const [route] = eventRoutes({ findNvr: () => NVR, service, sendIsapiError: () => undefined });
  const answers = [];
  const res = () => ({ on() {}, writeHead() {}, end(body) { answers.push(JSON.parse(body)); } });
  const url = new URL('http://x/api/nvrs/1a2b3c4d/events?from=2026-12-21T00:00:00&to=2026-12-21T23:59:59&camera=3');
  const context = { principal: { kind: 'legacy' } }; // sign-in off: the route is judged as the local admin
  await route.handler({ res: res(), params: { id: NVR.id }, url, context });
  await route.handler({ res: res(), params: { id: NVR.id }, url, context });
  assert.equal(searches, 1);
  assert.equal(answers[1].data.cached, true);
});

test('notes keep only checked fields, are written once at the start and updated at the end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-notes-'));
  const notes = createExportNotes({ dir });
  const id = 'rec_1a2b3c4d_3_20261221T100000_abcdef';
  const asked = { cameraNo: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:10:00', recorderName: 'Shop\n', password: 'x' };
  assert.equal(await notes.note(id, { ...asked, containedSecs: 125, partial: true }), true);
  assert.equal(await notes.note(id, asked, { onlyNew: true }), false, 'the end state is not overwritten by a late start note');
  assert.deepEqual(await notes.read(id), {
    cameraNo: 3, start: '2026-12-21T10:00:00', end: '2026-12-21T10:10:00', recorderName: 'Shop', containedSecs: 125, partial: true,
  });
  assert.equal(await notes.note('../evil', asked), false);
  assert.equal(await notes.read('../evil'), null);
  assert.equal(cleanNote({ ...asked, cameraNo: 0 }), null);
  await writeFile(path.join(dir, 'rec_1a2b3c4d_4_20261221T100000_abcdef.json'), '{}');
  assert.equal(await notes.prune(async (clipId) => clipId === id), 1);
  assert.deepEqual(await readdir(dir), [`${id}.json`]);
  await notes.forget(id);
  assert.deepEqual(await readdir(dir), []);
});
