// "Other angles": the rules of the pairs, who may see and change them, and the small pictures under a
// recording that follow the big one. Players are fakes; no recorder is contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_ANGLE_PAIRS, storedAngles, validateAngles } from '../src/camera-angles.js';
import { angleRoutes } from '../src/web/angle-routes.js';
import { createRecorderLifecycle } from '../src/recorder-lifecycle.js';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { anglesOf, createAngles, withAngles } from '../public/js/recordings/angles.js';

const NVR = { id: 'aabbccdd', name: 'Shop' };
const plain = (v) => JSON.parse(JSON.stringify(v));
const settle = () => new Promise((r) => setImmediate(r));

test('pairs are kept smaller number first, once, in order; anything else is refused', () => {
  assert.deepEqual(plain(validateAngles([[18, 16], [4, 13], [16, 18]]).value), [[4, 13], [16, 18]]);
  assert.deepEqual(plain(validateAngles([]).value), []);
  for (const bad of [undefined, 'x', {}, [[1]], [[1, 1]], [[0, 2]], [[1, 257]], [[1, '2']], [[1, 2, 3]], [null]]) assert.ok(validateAngles(bad).error, JSON.stringify(bad));
  assert.match(validateAngles(Array.from({ length: MAX_ANGLE_PAIRS + 1 }, () => [1, 2])).error, /at most/);
  assert.deepEqual(plain(storedAngles('damaged')), []);
});

function routes({ kept = [[1, 2], [3, 4]] } = {}) {
  const store = { pairs: validateAngles(kept).value };
  const [get, put] = angleRoutes({
    findNvr: async (res, id) => { if (id === NVR.id) return NVR; res.status = 404; return null; },
    angles: { get: async () => store.pairs, set: async (_id, pairs) => { store.pairs = pairs; } },
  });
  const run = async (route, context, body) => {
    const res = { status: 0, text: '', setHeader() {}, writeHead(s) { this.status = s; return this; }, end(t) { this.text = String(t ?? ''); } };
    const raw = body === undefined ? '' : JSON.stringify(body);
    const req = { headers: { 'content-type': 'application/json' }, async *[Symbol.asyncIterator]() { yield Buffer.from(raw); }, on() { return this; } };
    await route.handler({ req, res, params: { id: NVR.id }, context });
    return { status: res.status, body: JSON.parse(res.text) };
  };
  return { store, get: (c) => run(get, c), put: (c, body) => run(put, c, body), access: [get.access, put.access] };
}
const legacy = { principal: { kind: 'legacy' } };
/** Someone who may play only these cameras. */
const only = (...cameras) => ({ principal: { kind: 'user' }, snap: { org: { id: 'o1' } }, can: (perm, ref) => ({ allow: perm === 'playback.view' && cameras.includes(ref.cameraNo) }) });

test('a viewer is told only of pairs whose two cameras they may play', async () => {
  const r = routes();
  assert.deepEqual((await r.get(legacy)).body.data.pairs, [[1, 2], [3, 4]]);
  assert.deepEqual((await r.get(only(1, 2, 3))).body.data.pairs, [[1, 2]]);
  assert.deepEqual((await r.get(only())).body.data.pairs, []);
  assert.deepEqual(r.access.map((a) => a.perm), ['playback.view', 'recorders.manage']);
});

test('saving replaces what the person saw and keeps pairs they could not see', async () => {
  const r = routes();
  const saved = await r.put(only(1, 2, 5), { pairs: [[5, 1]] });
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.body.data.pairs, [[1, 5]]);
  assert.deepEqual(plain(r.store.pairs), [[1, 5], [3, 4]]);
  const refused = await r.put(legacy, { pairs: [[1, 1]] });
  assert.equal(refused.status, 400);
  assert.deepEqual(plain(r.store.pairs), [[1, 5], [3, 4]]);
});

test('the pairs go with the recorder when it is removed, not when its address changes', async () => {
  const gone = [];
  const life = createRecorderLifecycle({ cameraAngles: { remove: async (id) => { gone.push(id); } } });
  await life.moved(NVR.id);
  assert.deepEqual(gone, []);
  await life.forget(NVR.id);
  assert.deepEqual(gone, [NVR.id]);
});

test('which cameras go with one, and the list once they are changed', () => {
  const pairs = [[1, 3], [2, 3], [4, 5]];
  assert.deepEqual(anglesOf(pairs, 3), [1, 2]);
  assert.deepEqual(anglesOf(pairs, 9), []);
  assert.deepEqual(withAngles(pairs, 3, [4, 1]), [[4, 5], [3, 4], [1, 3]]);
});

function panel(t, { pairs = [[1, 2], [1, 3], [1, 4]], buffered = true, canEdit = true } = {}) {
  t.after(installFakeDom());
  const world = { now: 100_000, players: [], opened: [], saved: [], pairs };
  const makePlayer = (_stage, deps) => {
    const p = { deps, calls: [], at: null, active: false, paused: false, rate: 1 };
    world.players.push(p);
    return {
      play: (s) => { p.calls.push(['play', s]); p.at = s; p.active = true; p.paused = false; }, pause: () => { p.calls.push(['pause']); p.paused = true; },
      resume: () => { p.calls.push(['resume']); p.paused = false; }, stop: () => { p.active = false; p.at = null; p.calls.push(['stop']); },
      setSpeed: (r) => { p.rate = r; }, speed: () => p.rate, position: () => p.at, isActive: () => p.active, isPaused: () => p.paused, setMuted: (on) => { p.muted = on; },
    };
  };
  const angles = createAngles({
    api: { angles: async () => ({ pairs: world.pairs }), saveAngles: async (id, next) => { world.saved.push([id, next]); return { pairs: next }; }, video: () => null },
    formatClock: String, openCamera: (n) => world.opened.push(n), canEdit: () => canEdit, now: () => world.now, makePlayer,
  });
  const cameras = [1, 2, 3, 4, 5].map((cameraNo) => ({ cameraNo, name: `Cam ${cameraNo}` }));
  return { world, angles, show: async (cameraNo = 1) => { await angles.setCamera({ nvrId: NVR.id, cameraNo, cameras, buffered }); } };
}
/** Presses the tiles' own Play. */
const pressPlay = (angles, ...which) => which.forEach((i) => angles.element.querySelectorAll('.rec-angle')[i].querySelector('button').dispatch('click'));
const plays = (p) => p.calls.filter(([c]) => c === 'play').map(([, s]) => s);

test('hidden without other angles; two can play and the rest are offered by name', async (t) => {
  const { world, angles, show } = panel(t);
  await show(5);
  assert.equal(angles.element.hidden, true);
  await show(1);
  assert.equal(angles.element.hidden, false);
  assert.equal(world.players.length, 2);
  assert.ok(world.players.every((p) => p.muted));
  assert.deepEqual(angles.element.querySelector('.rec-angles-more').children.map((b) => b.textContent), ['Cam 4']);
  angles.element.querySelectorAll('button').find((b) => b.textContent === 'Open').dispatch('click');
  assert.deepEqual(world.opened, [2]);
  await show('all');
  assert.equal(angles.element.hidden, true);
  assert.equal(angles.editButton.hidden, true);
});

test('a recorder without kept recordings gets names only', async (t) => {
  const { world, angles, show } = panel(t, { buffered: false, canEdit: false });
  await show(1);
  assert.equal(world.players.length, 0);
  assert.equal(angles.element.querySelector('.rec-angles-more').children.length, 3);
  assert.equal(angles.editButton.hidden, true);
});

test('nothing is asked for until Play is pressed, and Stop lets go again', async (t) => {
  const { world, angles, show } = panel(t);
  await show(1);
  const [first, second] = world.players;
  angles.follow({ position: 1000, isPlaying: true, rate: 1 });
  assert.deepEqual([plays(first), plays(second)], [[], []]);
  pressPlay(angles, 0);
  assert.deepEqual([plays(first), plays(second)], [[1000], []], 'at once, and only the one pressed');
  pressPlay(angles, 0);
  assert.equal(first.active, false);
  world.now += 10_000;
  angles.follow({ position: 1010, isPlaying: true, rate: 1 });
  assert.deepEqual(plays(first), [1000], 'it stays stopped');
});

test('pressed beside a paused picture it shows that moment; before anything plays it waits', async (t) => {
  const { world, angles, show } = panel(t);
  await show(1);
  const [first] = world.players;
  pressPlay(angles, 0);
  assert.match(angles.element.querySelector('.rec-angle-said').textContent, /once the recording above plays/);
  angles.follow({ position: 1000, isPlaying: false, rate: 1 });
  assert.deepEqual(plays(first), [1000]);
  first.deps.onState('playing');
  assert.equal(first.paused, true);
});

test('the small ones follow the big one: its moment, speed, pause and jumps, but not every small drift', async (t) => {
  const { world, angles, show } = panel(t);
  await show(1);
  const [p] = world.players;
  pressPlay(angles, 0);
  const main = (position, more = {}) => angles.follow({ position, isPlaying: true, rate: 1, ...more });
  main(1000);
  assert.deepEqual(plays(p), [1000]);
  p.at = 1000.5; main(1001.5);
  assert.deepEqual(plays(p), [1000], 'close enough');
  main(1002, { isPlaying: false });
  assert.equal(p.paused, true);
  main(1002, { rate: 2 });
  assert.equal(p.paused, false);
  assert.equal(p.rate, 2);
  main(2000);
  assert.deepEqual(plays(p), [1000, 2000], 'a jump is followed at once');
  p.at = 1990; main(2001);
  assert.deepEqual(plays(p), [1000, 2000], 'drift waits until the last start has settled');
  world.now += 5000; main(2002);
  assert.deepEqual(plays(p), [1000, 2000, 2002]);
});

test('where one has nothing it says so and is asked again only a good way on', async (t) => {
  const { world, angles, show } = panel(t);
  await show(1);
  const [p] = world.players;
  pressPlay(angles, 0);
  angles.follow({ position: 1000, isPlaying: true, rate: 1 });
  p.active = false;
  p.deps.onState('ended');
  assert.equal(angles.element.querySelector('.rec-angle-said').textContent, 'Nothing recorded here then.');
  world.now += 60_000;
  for (let s = 1001; s < 1059; s += 1) angles.follow({ position: s, isPlaying: true, rate: 1 });
  assert.deepEqual(plays(p), [1000]);
  angles.follow({ position: 1060, isPlaying: true, rate: 1 });
  assert.deepEqual(plays(p), [1000, 1060]);
});

test('a small picture never asks the server to convert', async (t) => {
  const { world, show } = panel(t);
  await show(1);
  const { openVideo } = world.players[0].deps;
  await assert.rejects(openVideo(1000, null, true), { code: 'NO_CONVERT' });
  assert.equal(openVideo(1000, null, false), null, 'the camera\'s own video is asked for');
});

test('the editor saves the camera\'s own angles and leaves the others', async (t) => {
  const { world, angles, show } = panel(t, { pairs: [[1, 2], [3, 4]] });
  await show(1);
  angles.editButton.dispatch('click');
  const form = angles.element.querySelector('.rec-angles-form');
  assert.equal(form.hidden, false);
  const boxes = form.querySelectorAll('input');
  assert.deepEqual(boxes.map((b) => b.checked), [true, false, false, false]);
  boxes[0].checked = false;
  boxes[3].checked = true;
  await form.onsubmit({ preventDefault() {} });
  assert.deepEqual(world.saved, [[NVR.id, [[3, 4], [1, 5]]]]);
  assert.equal(form.hidden, true);
  await settle();
});
