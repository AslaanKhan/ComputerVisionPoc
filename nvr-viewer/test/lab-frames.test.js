import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createFindings } from '../tools/lab/findings-db.js';
import { parseSighting, parseTimelineQuery } from '../tools/lab/findings-validate.js';
import { createFramesHandler } from '../tools/lab/frames-routes.js';
import { parseBatch, parseSessionStart, parseWanted } from '../tools/lab/frames-validate.js';
import { createFrameUploads } from '../public/js/lab/frame-uploads.js';
import { oldPicturePick } from '../public/js/lab/frame-rank.js';

const T0 = Date.UTC(2026, 11, 21, 10, 0, 0);
const CAM = '1a2b3c4d:3';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(120, 5)]);
const JPEG_B64 = JPEG.toString('base64');
const BOX = { x: 0.1, y: 0.2, w: 0.1, h: 0.4 };

async function withFindings(fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-frames-'));
  const clock = { now: T0 };
  const findings = createFindings({ dir, days: 0, now: () => clock.now });
  try {
    await fn({ findings, frames: findings.frames, dir, clock });
  } finally {
    findings.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const crop = (trackId, seq, sharpness, over = {}) => ({ trackId, seq, at: T0 + seq * 40, sharpness, box: BOX, jpeg: JPEG_B64, ...over });
const batch = (crops, picks = []) => parseBatch({ crops, picks });

test('sighting pictures: new ones are stored, unchosen ones go with their files, the timeline shows them', async () => {
  await withFindings(async ({ findings, dir }) => {
    const pics = (list) => list.map(([at, thumb]) => ({ at, sharpness: 50, heightPx: 200, angle: 'front', main: at === T0 + 1000, ...(thumb ? { thumb: JPEG_B64 } : {}) }));
    const sighting = (pictures) => parseSighting({
      camera: CAM, trackId: 4, label: 'person', firstAt: T0, lastAt: T0 + 3000, score: 0.8, box: BOX, thumb: JPEG_B64, pictures,
    });
    const files = async () => (await readdir(path.join(dir, 'thumbs'))).filter((f) => f.startsWith('p-'));
    const { id } = await findings.addSighting(sighting(pics([[T0, 1], [T0 + 1000, 1], [T0 + 2000, 1]])));
    assert.equal((await files()).length, 3);
    await findings.addSighting(sighting(pics([[T0, 0], [T0 + 1000, 0], [T0 + 2500, 1]])));
    assert.equal((await files()).length, 3, 'the dropped picture took its file with it');
    const item = findings.timeline(parseTimelineQuery(new URLSearchParams())).items.find((i) => i.kind === 'sighting');
    assert.deepEqual(item.pictures.map((p) => p.at), [T0, T0 + 1000, T0 + 2500]);
    assert.equal(item.pictures.find((p) => p.main).at, T0 + 1000);
    assert.throws(() => sighting(pics([[T0, 1], [T0, 1]])), /different times/);
    await findings.removeSighting(id);
    assert.equal((await files()).length, 0);
  });
});

test('frame validation takes only JPEGs, known pick kinds and sane session lengths', () => {
  assert.equal(parseSessionStart({ camera: CAM, source: 'replay' }).minutes, 15);
  assert.throws(() => parseSessionStart({ camera: CAM, source: 'replay', minutes: 61 }), /minutes/);
  assert.throws(() => parseSessionStart({ camera: CAM, source: 'elsewhere' }), /source/);
  assert.throws(() => batch([crop(1, 1, 10, { jpeg: Buffer.from('not a jpeg!!').toString('base64') })]), /JPEG/);
  assert.throws(() => batch([], [{ trackId: 1, seq: 1, kind: 'picture-old' }]), /kind/);
  const b = batch([crop(1, 1, 10, { box: { x: -0.1, y: 0.5, w: 0.3, h: 0.7 } })]);
  assert.deepEqual(JSON.parse(b.crops[0].box), { x: 0, y: 0.5, w: 0.3, h: 0.7 });
  assert.equal(parseWanted({ camera: CAM, on: true }).minutes, 15);
});

test('a test session saves crops and picks, ranks the picks, and stops taking crops after its time', async () => {
  await withFindings(async ({ frames, dir, clock }) => {
    const s = frames.start(parseSessionStart({ camera: CAM, cameraName: 'Service area', source: 'replay', minutes: 2 }));
    assert.equal(s.endsAt - s.startedAt, 120000);
    const sharp = [5, 40, 10, 80, 20, 30, 60, 15, 25, 35];
    await frames.addBatch(s.id, batch(sharp.map((v, i) => crop(7, i + 1, v)), [
      { trackId: 7, seq: 4, kind: 'face' }, { trackId: 7, seq: 1, kind: 'face-now' }, { trackId: 7, seq: 3, kind: 'look' },
    ]));
    const again = await frames.addBatch(s.id, batch([crop(7, 1, 5)]));
    assert.equal(again.saved, 0, 'the same frame twice is kept once');
    assert.equal((await readdir(path.join(dir, 'frames', String(s.id)))).length, 10);

    const view = frames.session(s.id);
    assert.equal(view.crops, 10);
    assert.equal(view.people.length, 1);
    assert.equal(view.summary.face.avgRank, 1);
    assert.equal(view.summary['face-now'].avgRank, 10);
    assert.equal(view.summary['picture-old'].avgRank, 9, 'the old picture is the best looked-at frame');
    const t = frames.track(s.id, 7);
    assert.deepEqual(t.frames.map((f) => f.sharpness).slice(0, 3), [80, 60, 40]);
    assert.deepEqual(t.frames[0].picked, ['face']);
    assert.equal(t.frames[0].standing.sharperThan, 1);
    assert.equal(t.frames[0].box.h, BOX.h);

    clock.now = s.endsAt + 1;
    await assert.rejects(frames.addBatch(s.id, batch([crop(7, 20, 9)])), (err) => err.status === 409);
    assert.equal(frames.list()[0].stopReason, 'time');
    await assert.rejects(frames.file(s.id, '../findings.db'), (err) => err.status === 404);
    assert.equal((await frames.file(s.id, '7-4.jpg')).length, JPEG.length);

    await frames.remove(s.id);
    assert.equal(existsSync(path.join(dir, 'frames', String(s.id))), false);
    assert.equal(frames.list().length, 0);
  });
});

test('the old picture choice prefers tall and sharp among looked-at frames only', () => {
  const frames = [{ seq: 1, sharpness: 100, box: { h: 0.2 } }, { seq: 2, sharpness: 25, box: { h: 0.5 } }, { seq: 3, sharpness: 900, box: { h: 0.5 } }];
  assert.equal(oldPicturePick(frames, [{ seq: 1, kind: 'look' }, { seq: 2, kind: 'look' }]).seq, 2);
  assert.equal(oldPicturePick(frames, [{ seq: 3, kind: 'face' }]), null);
});

test('the Watch cameras switch per camera runs out after its minutes', async () => {
  await withFindings(async ({ frames, clock }) => {
    await frames.setWanted({ camera: CAM, on: true, minutes: 5 });
    assert.deepEqual(Object.keys(await frames.wanted()), [CAM]);
    clock.now += 5 * 60000 + 1;
    assert.deepEqual(await frames.wanted(), {});
    await frames.setWanted({ camera: CAM, on: true, minutes: 5 });
    await frames.setWanted({ camera: CAM, on: false, minutes: 5 });
    assert.deepEqual(await frames.wanted(), {});
  });
});

test('frame routes over HTTP: start, send crops, read, delete; other sites are refused', async () => {
  await withFindings(async ({ frames }) => {
    const handle = createFramesHandler(frames);
    const server = http.createServer((req, res) => handle(req, res, new URL(req.url, 'http://x').pathname.slice('/lab-findings/'.length)));
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${server.address().port}/lab-findings/frames/`;
    const call = async (method, rel, body, headers = {}) => {
      const res = await fetch(base + rel, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body) });
      return { status: res.status, json: await res.json().catch(() => null) };
    };
    try {
      const made = await call('POST', 'sessions', { camera: CAM, source: 'panel', minutes: 1 });
      assert.equal(made.status, 201);
      const id = made.json.data.id;
      assert.equal((await call('POST', `sessions/${id}/crops`, { crops: [crop(2, 1, 12)], picks: [{ trackId: 2, seq: 1, kind: 'picture' }] })).status, 200);
      assert.equal((await call('GET', `sessions/${id}`)).json.data.summary.picture.picks, 1);
      assert.equal((await call('GET', `sessions/${id}/tracks/2`)).json.data.frames.length, 1);
      const pic = await fetch(`${base}files/${id}/2-1.jpg`);
      assert.equal(pic.headers.get('content-type'), 'image/jpeg');
      assert.equal((await call('POST', `sessions/${id}/stop`, { dropped: 3 })).json.data.dropped, 3);
      assert.equal((await call('POST', `sessions/${id}/crops`, { crops: [crop(2, 2, 12)] })).status, 409);
      assert.equal((await call('GET', 'sessions', undefined, { Origin: 'http://evil.example' })).status, 403);
      assert.equal((await call('DELETE', `sessions/${id}`)).status, 200);
      assert.equal((await call('GET', `sessions/${id}`)).status, 404);
    } finally {
      server.close();
    }
  });
});

/** frame-uploads with a fake encoder, fetch and timer. */
function fakeUploads({ status = 200, ended = null } = {}) {
  const posts = [];
  const timers = [];
  const uploads = createFrameUploads({
    encode: async () => new Uint8Array([0xff, 0xd8, 1, 2]),
    fetchFn: async (url, init) => {
      posts.push({ url, body: JSON.parse(init.body) });
      return { ok: status === 200, status, json: async () => (status === 200 ? { success: true, data: { ended } } : { success: false, error: 'no' }) };
    },
    setTimer: (fn) => timers.push(fn),
  });
  const bitmaps = [];
  const bitmap = () => { const b = { closed: false, close() { this.closed = true; } }; bitmaps.push(b); return b; };
  const runTimers = async () => { while (timers.length) { timers.shift()(); await new Promise((r) => setImmediate(r)); } };
  return { uploads, posts, bitmap, bitmaps, runTimers };
}

test('frame uploads send crops and picks in batches and close every bitmap', async () => {
  const { uploads, posts, bitmap, bitmaps, runTimers } = fakeUploads();
  await uploads.add(bitmap(), { trackId: 1, seq: 1 }); // no session: dropped quietly
  uploads.start(9, '/lab-findings/');
  await Promise.all([1, 2, 3].map((seq) => uploads.add(bitmap(), { trackId: 1, seq, at: T0, sharpness: 3, box: BOX })));
  uploads.pick({ trackId: 1, seq: 2, kind: 'face' });
  await runTimers();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, '/lab-findings/frames/sessions/9/crops');
  assert.equal(posts[0].body.crops.length, 3);
  assert.equal(posts[0].body.crops[0].bytes, undefined, 'only what the server takes');
  assert.deepEqual(posts[0].body.picks, [{ trackId: 1, seq: 2, kind: 'face' }]);
  assert.equal(uploads.status().saved, 3);
  assert.ok(bitmaps.every((b) => b.closed));
});

test('frame uploads drop crops rather than queue without end, and stop when the server says the time is up', async () => {
  const { uploads, bitmap, bitmaps, runTimers, posts } = fakeUploads({ status: 409 });
  uploads.start(3, '/x/');
  await Promise.all(Array.from({ length: 20 }, (_, i) => uploads.add(bitmap(), { trackId: 1, seq: i + 1 })));
  assert.equal(uploads.status().dropped, 8, 'at most 12 encode at once');
  await runTimers();
  assert.equal(posts.length, 1);
  assert.equal(uploads.active(), false);
  assert.equal(uploads.status().ended, 'time');
  assert.ok(bitmaps.every((b) => b.closed));
});

test('switching the test off sends what still waits before ending', async () => {
  const { uploads, bitmap, posts } = fakeUploads();
  uploads.start(4, '/x/');
  await uploads.add(bitmap(), { trackId: 2, seq: 1 });
  uploads.pick({ trackId: 2, seq: 1, kind: 'picture' });
  await uploads.finish('asked');
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.crops.length, 1);
  assert.equal(posts[0].body.picks.length, 1);
  assert.equal(uploads.active(), false);
  assert.equal(uploads.status().saved, 1);
  assert.equal(uploads.status().ended, 'asked');
});
