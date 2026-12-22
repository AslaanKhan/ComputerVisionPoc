import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { MAX_PRESENT, createRtcPresence, validatePresence } from '../src/media/rtc-presence.js';
import { liveRoutes } from '../src/web/live-routes.js';
import { BEAT_MS, createHeartbeat, newViewerId } from '../public/js/rtc-heartbeat.js';

const STREAM = 'nvr_0a1b2c3d_102';
const VIEWER = '0123456789abcdef';

function fakeKeeper() {
  const calls = [];
  return {
    calls,
    viewerJoined: (s) => calls.push(`join ${s}`),
    viewerPlaying: (s) => calls.push(`play ${s}`),
    viewerLeft: (s) => calls.push(`left ${s}`),
  };
}

test('a low-delay page counts as one viewer until it says it left', () => {
  const keeper = fakeKeeper();
  const presence = createRtcPresence({ keeper, ttlMs: 60_000 });
  assert.equal(presence.beat(STREAM, VIEWER, true), true);
  assert.equal(presence.beat(STREAM, VIEWER, true), true, 'a repeat beat only keeps it');
  assert.deepEqual(keeper.calls, [`join ${STREAM}`, `play ${STREAM}`]);
  assert.equal(presence.size(), 1);
  presence.beat(STREAM, VIEWER, false);
  presence.beat(STREAM, VIEWER, false); // leaving twice is harmless
  assert.deepEqual(keeper.calls.slice(2), [`left ${STREAM}`]);
  assert.equal(presence.size(), 0);
});

test('a page that goes quiet is forgotten after the time limit', async () => {
  const keeper = fakeKeeper();
  const presence = createRtcPresence({ keeper, ttlMs: 20 });
  presence.beat(STREAM, VIEWER, true);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(presence.size(), 0);
  assert.equal(keeper.calls.at(-1), `left ${STREAM}`);
});

test('no more than MAX_PRESENT pages are counted; stop lets all of them go', () => {
  const keeper = fakeKeeper();
  const presence = createRtcPresence({ keeper, ttlMs: 60_000 });
  for (let i = 0; i < MAX_PRESENT; i += 1) presence.beat(STREAM, i.toString(16).padStart(16, '0'), true);
  assert.equal(presence.beat(STREAM, 'ffffffffffffffff', true), false);
  presence.stop();
  assert.equal(presence.size(), 0);
  assert.equal(keeper.calls.filter((c) => c.startsWith('left')).length, MAX_PRESENT);
});

test('heartbeats are checked at the door', () => {
  assert.ok(validatePresence({ stream: STREAM, viewer: VIEWER, watching: true }).value);
  assert.ok(validatePresence(null).error);
  assert.ok(validatePresence({ stream: 'exec:calc', viewer: VIEWER, watching: true }).error);
  assert.ok(validatePresence({ stream: STREAM, viewer: 'ABC', watching: true }).error);
  assert.ok(validatePresence({ stream: STREAM, viewer: VIEWER, watching: 'yes' }).error);
});

/** Calls the POST /api/live-presence handler with a JSON body; returns { status, body }. */
async function postPresence(routes, body) {
  const route = routes.find((r) => r.method === 'POST' && r.pattern.test('/api/live-presence'));
  const req = Readable.from([Buffer.from(JSON.stringify(body))]);
  let status = 0;
  let text = '';
  const res = { writeHead: (s) => { status = s; }, end: (b) => { text = b; } };
  await route.handler({ req, res, params: {}, url: new URL('http://x/api/live-presence') });
  return { status, body: JSON.parse(text) };
}

test('POST /api/live-presence: counted for a known recorder, refused otherwise', async () => {
  const keeper = { ...fakeKeeper(), status: () => [] };
  const store = { get: (id) => (id === '0a1b2c3d' ? { name: 'Shop' } : null) };
  const routes = liveRoutes({ store, stats: { summary: () => [] }, keeper, presence: createRtcPresence({ keeper, ttlMs: 60_000 }) });
  const counted = await postPresence(routes, { stream: STREAM, viewer: VIEWER, watching: true });
  assert.deepEqual([counted.status, counted.body.data], [200, { counted: true }]);
  assert.equal(keeper.calls[0], `join ${STREAM}`);
  assert.equal((await postPresence(routes, { stream: 'nvr_ffffffff_102', viewer: VIEWER, watching: true })).status, 404);
  assert.equal((await postPresence(routes, { stream: STREAM, viewer: 'x', watching: true })).status, 400);
  const noKeeper = liveRoutes({ store, stats: { summary: () => [] } });
  assert.deepEqual((await postPresence(noKeeper, { stream: STREAM, viewer: VIEWER, watching: true })).body.data, { counted: false });
});

test('the page beats only while in low delay, and says goodbye when it leaves', () => {
  const sent = [];
  const timers = new Set();
  const beat = createHeartbeat({
    stream: STREAM, viewer: VIEWER, send: (body, opts) => sent.push({ ...body, ...opts }),
    every: (fn) => { const t = { fn }; timers.add(t); return t; }, cancel: (t) => timers.delete(t),
  });
  beat.update('trying');
  assert.equal(sent.length, 0, 'nothing to say before WebRTC carries the video');
  beat.update('low');
  beat.update('low');
  assert.equal(timers.size, 1);
  [...timers][0].fn();
  assert.deepEqual(sent.map((s) => s.watching), [true, true]);
  beat.update('standard');
  assert.deepEqual(sent.at(-1), { stream: STREAM, viewer: VIEWER, watching: false, last: false });
  assert.equal(timers.size, 0);
  beat.update('low');
  beat.stop();
  assert.deepEqual(sent.at(-1), { stream: STREAM, viewer: VIEWER, watching: false, last: true });
  beat.stop();
  assert.equal(sent.length, 5, 'stopping twice sends one goodbye');
  assert.ok(BEAT_MS < 25_000, 'beats come well within the server\'s time limit');
});

test('viewer ids are 16 hex characters and a failing send does not throw', () => {
  assert.match(newViewerId(), /^[a-f0-9]{16}$/);
  assert.equal(newViewerId(() => new Uint8Array([0, 1, 2, 255, 16, 32, 64, 128])), '000102ff10204080');
  const beat = createHeartbeat({ stream: STREAM, send: () => { throw new Error('offline'); }, every: () => 1, cancel: () => {} });
  assert.doesNotThrow(() => beat.update('low'));
});
