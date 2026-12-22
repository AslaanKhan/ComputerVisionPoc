// Security review fixes 1–3: the playback window (a grant's playbackMaxDays, the plan's limit.playbackDays, a guest
// link's playbackFrom/To) holds for every way recordings leave the recorder: exports (and their continuations),
// play sessions (never past the link's playbackTo), timeline pictures and the event log.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { guardRoutes } from '../src/web/access.js';
import { clipRoutes } from '../src/web/clip-routes.js';
import { recordingRoutes } from '../src/web/recording-routes.js';
import { previewRoutes } from '../src/web/preview-routes.js';
import { eventRoutes } from '../src/web/event-routes.js';
import { can } from '../src/policy/can.js';
import { buildTree } from '../src/policy/tree.js';
import { formatClock } from '../src/recordings/clock.js';
import { NOW, DAY, TREE_INPUT, ctx, grant, snapshot, user } from './helpers/policy-fixture.js';

const REC = 'a1b2c3d4'; // the fixture's rec-1, cameras 1 and 2
const HOUR = 3_600_000;
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
/** The fixture's tree, its sites on UTC so the recorder's clock reads like the instants here. */
const UTC_TREE = buildTree({ ...TREE_INPUT, sites: TREE_INPUT.sites.map((s) => ({ ...s, timeZone: 'UTC' })) });
const clock = (ms) => formatClock(Math.floor(ms / 1000));
const secs = (ms) => Math.floor(ms / 1000);

/** A signed-in user judged by the real can() on a snapshot. */
const realContexts = (snap) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze(user('u-op')), snap: { ...snap, tree: UTC_TREE }, requestId: 'r1', ip: '203.0.113.7',
    policyVersion: 'v', can: (perm, ref) => can(user('u-op'), perm, ref, ctx(), { ...snap, tree: UTC_TREE }),
  }),
});
/** A principal whose can() is `who` (a guest link's window, for instance). */
const fakeContexts = (who, kind = 'guest') => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind, shareLink: { id: 'l1' } }), snap: { org: { id: 'org-acme' }, tree: UTC_TREE },
    requestId: 'r1', ip: '203.0.113.7', policyVersion: 'v', can: who,
  }),
});

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 0, body: null, raw: null, headersSent: false, writableFinished: false, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(status, h = {}) { this.statusCode = status; this.headersSent = true; Object.assign(this.headers, h); },
    write() { return true; },
    end(text) {
      if (!this.headersSent) this.writeHead(200);
      if (Buffer.isBuffer(text)) this.raw = text; else this.body = text ? JSON.parse(text) : null;
      this.writableFinished = true;
    },
  });
  return res;
}

async function call(routes, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = fakeRes();
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), {
    headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' },
  });
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

const recorders = [{ id: REC, name: 'Shop', vendor: 'hikvision' }];
const store = { list: async () => recorders, get: async (id) => recorders.find((r) => r.id === id) ?? null };
const findNvr = async (_res, id) => store.get(id);

/** The recorder's side of an export: what it was asked, and the job the clip store was given. */
function exportWorld() {
  const asked = [];
  const started = [];
  const service = {
    playbackSource: async (_nvr, opts) => { asked.push(opts); return 'rtsp://example.invalid/rec'; },
    endPlayback: () => true,
    recordingSupport: async () => ({ search: true, playback: true, controls: false }),
  };
  const clips = {
    available: async () => ({ available: true }),
    running: () => [],
    start: async (spec) => { started.push(spec); return { id: `rec_${REC}_1_20261222T000000_abcdef`, state: 'recording' }; },
  };
  const playback = { open: async () => true, close: async () => true };
  return { asked, started, routes: clipRoutes({ store, service, clips, ensureStream: async () => true, playback }) };
}

const exportBody = (fromMs, toMs, camera = 1) => ({ camera, start: clock(fromMs), end: clock(toMs) });

test('an export older than a one-day grant is refused PLAYBACK_TOO_OLD; inside it, it starts', async () => {
  const snap = snapshot({ userId: 'u-op', grants: [grant('user', 'u-op', { type: 'camera', id: 'cam-1-1' }, 'operator', { playbackMaxDays: 1 })] });
  const world = exportWorld();
  const routes = guardRoutes(world.routes, { contexts: realContexts(snap) });
  const old = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(NOW - 2 * DAY, NOW - 2 * DAY + 10 * 60_000));
  assert.equal(old.statusCode, 403, JSON.stringify(old.body));
  assert.equal(old.body.code, 'PLAYBACK_TOO_OLD');
  assert.equal(world.asked.length, 0, 'the recorder was not asked');

  const recent = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(NOW - 12 * HOUR, NOW - 12 * HOUR + 10 * 60_000));
  assert.equal(recent.statusCode, 201, JSON.stringify(recent.body));
  assert.equal(world.asked[0].start, secs(NOW - 12 * HOUR));
});

test('the plan\'s limit.playbackDays caps an export when the grant has no cap of its own', async () => {
  const snap = snapshot({
    userId: 'u-op', grants: [grant('user', 'u-op', { type: 'camera', id: 'cam-1-1' }, 'operator')],
    entitlementInput: { overrides: [{ featureKey: 'limit.playbackDays', enabled: true, limitValue: 3 }] },
  });
  const world = exportWorld();
  const routes = guardRoutes(world.routes, { contexts: realContexts(snap) });
  const old = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(NOW - 5 * DAY, NOW - 5 * DAY + 60_000));
  assert.equal(old.statusCode, 403);
  assert.equal(old.body.code, 'PLAYBACK_TOO_OLD');
  const ok = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(NOW - 2 * DAY, NOW - 2 * DAY + 60_000));
  assert.equal(ok.statusCode, 201, JSON.stringify(ok.body));
});

/** A guest link that shows camera 1's recordings from `from` to `to` (epoch ms). */
const linkWindow = (from, to, perms = ['playback.view', 'exports.create', 'previews.view', 'events.view']) => (perm, ref) => {
  const camOk = ref?.type === 'camera' && (ref.cameraNo === 1 || ref.cameraId === 'cam-1-1');
  return perms.includes(perm) && (camOk || (perm === 'events.view' && ref?.type === 'recorder'))
    ? { allow: true, obligations: { playbackFrom: from, playbackTo: to, until: null } } : DENIED;
};

test('an export ends at a guest link\'s playbackTo, and one that starts at or after it is refused', async () => {
  const to = NOW - DAY;
  const world = exportWorld();
  const routes = guardRoutes(world.routes, { contexts: fakeContexts(linkWindow(NOW - 3 * DAY, to)) });
  const across = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(to - 10 * 60_000, to + 10 * 60_000));
  assert.equal(across.statusCode, 201, JSON.stringify(across.body));
  assert.equal(world.asked[0].end, secs(to), 'the recorder is asked up to the link\'s end only');
  assert.equal(world.started[0].maxSecs, 600, 'the saved video is ten minutes long, not twenty');

  // The recorder stops early: the export goes on from where it got to, never past the end.
  assert.equal(await world.started[0].continueFrom(600), null, 'nothing is left to fetch');
  assert.equal(world.asked.length, 1);
  assert.ok(await world.started[0].continueFrom(300));
  assert.equal(world.asked[1].end, secs(to));

  const after = await call(routes, 'POST', `/api/nvrs/${REC}/exports`, exportBody(to, to + 60_000));
  assert.equal(after.statusCode, 403);
  assert.equal(after.body.code, 'PLAYBACK_TOO_OLD');
});

test('a play session never runs past a guest link\'s playbackTo', async () => {
  const to = NOW - DAY;
  const asked = [];
  const service = {
    recordingSupport: async () => ({ search: true, playback: true, controls: false }),
    playbackSource: async (_nvr, opts) => { asked.push(opts); return 'rtsp://example.invalid/rec'; },
  };
  const media = { status: () => ({ running: true }) };
  const playback = { open: async () => true, close: async () => true };
  const routes = guardRoutes(recordingRoutes({ findNvr, service, media, playback, sendIsapiError: () => {} }),
    { contexts: fakeContexts(linkWindow(NOW - 3 * DAY, to)) });
  const started = await call(routes, 'POST', `/api/nvrs/${REC}/playback`, { camera: 1, start: clock(to - HOUR) });
  assert.equal(started.statusCode, 201, JSON.stringify(started.body));
  assert.equal(asked[0].end, secs(to), 'one hour, not three');
  assert.equal(started.body.data.end, clock(to));

  const atEnd = await call(routes, 'POST', `/api/nvrs/${REC}/playback`, { camera: 1, start: clock(to) });
  assert.equal(atEnd.statusCode, 403);
  assert.equal(atEnd.body.code, 'PLAYBACK_TOO_OLD');
});

test('timeline pictures stay inside the playback window', async () => {
  const from = NOW - 2 * DAY;
  const to = NOW - DAY;
  const asked = [];
  const entries = [{ at: from - HOUR }, { at: from + HOUR }, { at: to + HOUR }];
  const store = {
    nearest: (_id, _no, at, gap) => entries.filter((e) => Math.abs(e.at - at) <= gap)
      .sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0] ?? null,
    read: async () => Buffer.from('jpeg'),
    times: (_id, _no, f, t) => { asked.push([f, t]); return entries.map((e) => e.at).filter((at) => at >= f && at <= t); },
  };
  const previews = { store, settings: { everySecs: 60, keepDays: 7, maxMb: 100 }, scheduler: { status: () => [] } };
  const routes = guardRoutes(previewRoutes({ findNvr, previews }), { contexts: fakeContexts(linkWindow(from, to)) });

  const before = await call(routes, 'GET', `/api/nvrs/${REC}/previews/1?at=${from - HOUR}`);
  assert.equal(before.statusCode, 404, 'a picture from before the window is not sent');
  const inside = await call(routes, 'GET', `/api/nvrs/${REC}/previews/1?at=${from + HOUR}`);
  assert.equal(inside.statusCode, 200);
  const afterEnd = await call(routes, 'GET', `/api/nvrs/${REC}/previews/1?at=${to + HOUR}`);
  assert.equal(afterEnd.statusCode, 404, 'nor one from after it');

  const times = await call(routes, 'GET', `/api/nvrs/${REC}/previews/1/times?from=${from - 2 * HOUR}&to=${to + 2 * HOUR}`);
  assert.equal(times.statusCode, 200, JSON.stringify(times.body));
  assert.deepEqual(times.body.data.times, [from + HOUR]);
  assert.deepEqual(asked[0], [from, to], 'the store is asked for the window only');
  const outside = await call(routes, 'GET', `/api/nvrs/${REC}/previews/1/times?from=${to + HOUR}&to=${to + 2 * HOUR}`);
  assert.deepEqual(outside.body.data.times, []);
});

test('the event log is clamped to the window, and camera entries need playback.view on their camera', async () => {
  const from = NOW - 2 * DAY;
  const to = NOW - DAY;
  const asked = [];
  const ev = (ms, cameraNo) => ({ time: secs(ms), end: null, category: 'motion', label: 'Motion', cameraNo, detail: '', source: 'x' });
  const service = {
    recordingSupport: async () => ({ playback: true }),
    searchEvents: async (_nvr, q) => {
      asked.push(q);
      return { truncated: false, notes: [], events: [ev(from - HOUR, 1), ev(from + HOUR, 1), ev(from + HOUR, 2), ev(from + 2 * HOUR, null)] };
    },
  };
  // events.view everywhere on the recorder; playback.view on camera 1 only.
  const who = (perm, ref) => {
    if (perm === 'events.view' && ref?.type) return { allow: true, obligations: { playbackFrom: from, playbackTo: to, until: null } };
    return linkWindow(from, to, ['playback.view'])(perm, ref);
  };
  const routes = guardRoutes(eventRoutes({ findNvr, service, sendIsapiError: () => {} }), { contexts: fakeContexts(who, 'user') });

  const res = await call(routes, 'GET', `/api/nvrs/${REC}/events?from=${clock(from - 6 * HOUR)}&to=${clock(from + 6 * HOUR)}`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(asked[0].from, secs(from), 'the recorder is asked from the window\'s start');
  assert.equal(res.body.data.from, clock(from));
  assert.deepEqual(res.body.data.events.map((e) => [e.time, e.cameraNo]),
    [[clock(from + HOUR), 1], [clock(from + 2 * HOUR), null]], 'old and camera-2 entries are left out');

  asked.length = 0;
  const old = await call(routes, 'GET', `/api/nvrs/${REC}/events?from=${clock(from - 12 * HOUR)}&to=${clock(from - 6 * HOUR)}`);
  assert.equal(old.statusCode, 200);
  assert.deepEqual(old.body.data.events, []);
  assert.equal(asked.length, 0, 'the recorder is not asked for a day outside the window');
});
