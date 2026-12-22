// T3.5–T3.8: a user with partial rights sees only what they hold (spec §9.3): lists and camera lists are
// filtered item by item, recordings are clamped to the playback window, a play session belongs to whoever
// opened it, and the alert stream sends each listener only its own alerts. The legacy principal is unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { guardRoutes } from '../src/web/access.js';
import { createRequestContexts } from '../src/web/context.js';
import { buildRoutes } from '../src/web/routes.js';
import { eventRoutes } from '../src/web/event-routes.js';
import { bookmarkRoutes } from '../src/web/bookmark-routes.js';
import { evidenceRoutes } from '../src/web/evidence-routes.js';
import { alertRoutes } from '../src/web/alert-routes.js';

const SHOP = 'aaaaaaaa';
const DEPOT = 'bbbbbbbb';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const DAY = 86_400_000;
const HOUR = 3_600_000;
const NOW = Date.parse('2026-12-22T12:00:00Z');

/**
 * Ann holds, on the shop's camera 1 only: recorders.read, playback.view (the last 2 days), events.view,
 * bookmarks.read, evidence.read, alerts.view, ptz.control; nothing on camera 2 or the depot.
 */
/** And, org-wide, the saved views and tours. */
const ORG_RIGHTS = new Set(['views.read', 'views.manage', 'tours.manage']);
const CAMERA_RIGHTS = new Set(['recorders.read', 'live.view', 'playback.view', 'events.view', 'bookmarks.read', 'evidence.read', 'alerts.view', 'ptz.control']);
function annCan(perm, ref) {
  if (ref?.type === 'org' && ORG_RIGHTS.has(perm)) return { allow: true, obligations: {} };
  if (!ref || ref.type === 'org') return DENIED;
  if (ref.recorderId !== SHOP) return DENIED;
  if (ref.type === 'recorder') return perm === 'recorders.read' ? { allow: true, obligations: {} } : DENIED;
  if (ref.type === 'org') return DENIED;
  if (ref.cameraNo !== 1 || !CAMERA_RIGHTS.has(perm)) return DENIED;
  return { allow: true, obligations: { playbackFrom: perm === 'playback.view' ? NOW - 2 * DAY : null } };
}

/** The shop's clock is read in its site's time zone: UTC here, so the window's times are easy to read. */
const treeIn = (timeZone) => ({
  sites: [{ id: 'site-1', timeZone }],
  recorders: [{ id: 'r-shop', publicId: SHOP, siteId: 'site-1' }, { id: 'r-depot', publicId: DEPOT, siteId: 'site-1' }],
  cameras: [{ id: 'c1', recorderId: 'r-shop', cameraNo: 1 }, { id: 'c2', recorderId: 'r-shop', cameraNo: 2 }],
});
const tree = treeIn('UTC');
const camNo = (ref) => tree.cameras.find((c) => c.id === ref.cameraId)?.cameraNo;
/** can() as the policy answers it: a camera named by id is the shop's. */
const judge = (who) => (perm, ref) => (ref?.cameraId ? who(perm, { ...ref, recorderId: SHOP, cameraNo: camNo(ref) }) : who(perm, ref));

const userContexts = (sessionId = 's-ann', who = annCan, inTree = tree) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'user', userId: 'u-ann', sessionId }), snap: { org: { id: 'o1' }, tree: inTree },
    requestId: 'r1', ip: '127.0.0.1', policyVersion: 'v', can: judge(who),
  }),
});
const legacyContexts = () => createRequestContexts({ now: () => NOW });

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, {
    statusCode: 0, body: null, headersSent: false, writableFinished: false, written: [],
    setHeader() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(chunk) { this.written.push(String(chunk)); return true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; this.writableFinished = true; },
  });
  return res;
}

function bodyReq(body, headers = {}) {
  return Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json', ...headers }, socket: { remoteAddress: '127.0.0.1' } });
}

async function call(routes, method, path, body, headers = {}) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = fakeRes();
  const req = body === undefined ? Object.assign(new EventEmitter(), { headers: {}, socket: { remoteAddress: '127.0.0.1' } }) : bodyReq(body, headers);
  res.req = req;
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

const recorders = [{ id: SHOP, name: 'Shop', brand: 'hikvision' }, { id: DEPOT, name: 'Depot', brand: 'hikvision' }];
const store = { list: async () => recorders, get: async (id) => recorders.find((r) => r.id === id) ?? null };
const searched = [];
/** The events below happened a day ago (inside Ann's two-day window), on the recorder's UTC clock. */
const EVENT_SECS = Math.floor((NOW - DAY) / 1000);
const service = {
  recordingSupport: async () => ({ search: true, playback: true, controls: false }),
  searchRecordings: async (_nvr, q) => { searched.push(q); return q.cameraNos.map((cameraNo) => ({ cameraNo, truncated: false, segments: [] })); },
  playbackSource: async () => 'rtsp://example.invalid/x',
  searchEvents: async () => ({ truncated: false, notes: [], events: [
    { time: EVENT_SECS + 1, end: null, category: 'motion', label: 'Motion', cameraNo: 1, detail: '', source: 'x' },
    { time: EVENT_SECS + 2, end: null, category: 'motion', label: 'Motion', cameraNo: 2, detail: '', source: 'x' },
    { time: EVENT_SECS + 3, end: null, category: 'disk', label: 'Disk', cameraNo: null, detail: '', source: 'x' },
  ] }),
  ptzCapabilities: async () => [],
};
const media = { status: () => ({ running: true }), registerStream: async () => true, removeStream: async () => true };
const ptz = { capabilities: async (_nvr, nos) => nos.map((n) => ({ cameraNo: n })) };

const rawRoutes = () => [
  ...buildRoutes({ store, service, media, ptz }),
  ...eventRoutes({ findNvr: async (res, id) => store.get(id), service, sendIsapiError: () => {} }),
];
const app = (contexts, raw = rawRoutes()) => guardRoutes(raw, { contexts });

const clock = (ms) => new Date(ms).toISOString().slice(0, 19);

test('the recorder list shows only the recorders the user may read; the legacy principal sees all', async () => {
  const ann = await call(app(userContexts()), 'GET', '/api/nvrs');
  assert.equal(ann.statusCode, 200, JSON.stringify(ann.body));
  assert.deepEqual(ann.body.data.map((n) => n.id), [SHOP]);
  const legacy = await call(app(legacyContexts()), 'GET', '/api/nvrs');
  assert.deepEqual(legacy.body.data.map((n) => n.id), [SHOP, DEPOT]);
});

test('PTZ answers only for the cameras the user may move', async () => {
  const res = await call(app(userContexts()), 'GET', `/api/nvrs/${SHOP}/ptz?cameras=1,2`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.cameras.map((c) => c.cameraNo), [1]);
});

test('a recordings search asks only for allowed cameras, from no earlier than the playback window', async () => {
  searched.length = 0;
  const from = clock(NOW - 5 * DAY);
  const to = clock(NOW - 5 * DAY + 3_600_000);
  const old = await call(app(userContexts()), 'GET', `/api/nvrs/${SHOP}/recordings?camera=1,2&from=${from}&to=${to}`);
  assert.equal(old.statusCode, 200, JSON.stringify(old.body));
  assert.ok(old.body.data, JSON.stringify(old.body));
  assert.deepEqual(old.body.data.cameras, [], 'an hour five days ago is outside a two-day window');
  assert.equal(searched.length, 0, 'the recorder was not asked');

  const recent = await call(app(userContexts()), 'GET', `/api/nvrs/${SHOP}/recordings?camera=1,2&from=${clock(NOW - 2 * DAY - 3_600_000)}&to=${clock(NOW - 2 * DAY + 3_600_000)}`);
  assert.equal(recent.statusCode, 200, JSON.stringify(recent.body));
  assert.deepEqual(recent.body.data.cameras.map((c) => c.cameraNo), [1]);
  assert.deepEqual(searched[0].cameraNos, [1]);
  assert.equal(searched[0].from, Math.ceil((NOW - 2 * DAY) / 1000), 'clamped to the window');

  const legacy = await call(app(legacyContexts()), 'GET', `/api/nvrs/${SHOP}/recordings?camera=1,2&from=${from}&to=${to}`);
  assert.deepEqual(legacy.body.data.cameras.map((c) => c.cameraNo), [1, 2]);
});

test('the window is read on the recorder\'s own clock: a +05:30 recorder\'s limit is 17:30 there, not 12:00', async () => {
  searched.length = 0;
  const kolkata = userContexts('s-ann', annCan, treeIn('Asia/Kolkata'));
  const day = clock(NOW - 2 * DAY).slice(0, 10);
  const res = await call(app(kolkata), 'GET', `/api/nvrs/${SHOP}/recordings?camera=1&from=${day}T13:00:00&to=${day}T20:00:00`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.from, `${day}T17:30:00`, 'two days ago at 12:00 UTC is 17:30 on the recorder');
  const early = await call(app(kolkata), 'POST', `/api/nvrs/${SHOP}/playback`, { camera: 1, start: `${day}T17:00:00` });
  assert.equal(early.statusCode, 403, 'half an hour before the limit, on the recorder\'s clock');
  assert.equal(early.body.code, 'PLAYBACK_TOO_OLD');
});

test('each camera keeps its own playback window: a longer one on camera 1 does not widen camera 2\'s', async () => {
  // Camera 1 (the first allow the route finds) may go back 7 days, camera 2 only 2.
  const days = { 1: 7, 2: 2 };
  const twoCams = (perm, ref) => (ref?.type === 'camera' && ref.recorderId === SHOP && days[ref.cameraNo] && perm === 'playback.view'
    ? { allow: true, obligations: { playbackFrom: NOW - days[ref.cameraNo] * DAY } } : DENIED);
  const whole = { ...service, searchRecordings: async (_nvr, q) => { searched.push(q); return q.cameraNos.map((cameraNo) => ({ cameraNo, truncated: false,
    segments: [{ start: q.from, end: q.to, type: 'continuous' }] })); } };
  const routes = guardRoutes(buildRoutes({ store, service: whole, media, ptz }), { contexts: userContexts('s-ann', twoCams) });
  searched.length = 0;
  const res = await call(routes, 'GET', `/api/nvrs/${SHOP}/recordings?camera=1,2&from=${clock(NOW - 2 * DAY - 12 * HOUR)}&to=${clock(NOW - 2 * DAY + 6 * HOUR)}`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  const byCam = Object.fromEntries(res.body.data.cameras.map((c) => [c.cameraNo, c.segments]));
  assert.equal(byCam[1][0].start, clock(NOW - 2 * DAY - 12 * HOUR), 'camera 1: all of it is inside its 7 days');
  assert.equal(byCam[2][0].start, clock(NOW - 2 * DAY), 'camera 2: clipped to its own 2 days');

  searched.length = 0;
  const old = await call(routes, 'GET', `/api/nvrs/${SHOP}/recordings?camera=1,2&from=${clock(NOW - 5 * DAY)}&to=${clock(NOW - 5 * DAY + HOUR)}`);
  assert.deepEqual(old.body.data.cameras.map((c) => c.cameraNo), [1], 'camera 2 has nothing in that hour');
  assert.deepEqual(searched[0].cameraNos, [1], 'and the recorder is not asked for it');
});

test('playing a recording older than the window is refused with PLAYBACK_TOO_OLD', async () => {
  const res = await call(app(userContexts()), 'POST', `/api/nvrs/${SHOP}/playback`, { camera: 1, start: clock(NOW - 5 * DAY) });
  assert.equal(res.statusCode, 403);
  assert.equal(res.body.code, 'PLAYBACK_TOO_OLD');
});

test('a play session is stopped by whoever opened it; another session needs exports.manage', async () => {
  const raw = rawRoutes();
  const routes = app(userContexts('s-ann'), raw);
  const started = await call(routes, 'POST', `/api/nvrs/${SHOP}/playback`, { camera: 1, start: clock(NOW - DAY) });
  assert.equal(started.statusCode, 201, JSON.stringify(started.body));
  const { stream } = started.body.data;
  const other = await call(app(userContexts('s-other'), raw), 'DELETE', `/api/nvrs/${SHOP}/playback/${stream}`);
  assert.equal(other.statusCode, 403, 'another sign-in session may not stop it');
  const own = await call(routes, 'DELETE', `/api/nvrs/${SHOP}/playback/${stream}`);
  assert.equal(own.statusCode, 200, JSON.stringify(own.body));
});

test('events list only the allowed camera, and recorder-wide events need the recorder right', async () => {
  const res = await call(app(userContexts()), 'GET', `/api/nvrs/${SHOP}/events?from=${clock(NOW - DAY)}&to=${clock(NOW - DAY + 3_600_000)}`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.events.map((e) => e.cameraNo), [1]);
});

test('bookmarks and evidence packs are filtered by camera', async () => {
  const bookmarks = { list: async () => [{ id: 'b1', nvrId: SHOP, cameraNo: 1 }, { id: 'b2', nvrId: SHOP, cameraNo: 2 }, { id: 'b3', nvrId: DEPOT, cameraNo: 1 }] };
  const packs = { watermarkReady: () => true, list: () => [{ id: 'p1', nvrId: SHOP, cameraNo: 2 }, { id: 'p2', nvrId: SHOP, cameraNo: 1 }] };
  const routes = guardRoutes([...bookmarkRoutes({ store, bookmarks }), ...evidenceRoutes({ store, packs })], { contexts: userContexts() });
  const b = await call(routes, 'GET', '/api/bookmarks');
  assert.equal(b.statusCode, 200, JSON.stringify(b.body));
  assert.deepEqual(b.body.data.bookmarks.map((x) => x.id), ['b1']);
  const p = await call(routes, 'GET', '/api/evidence');
  assert.deepEqual(p.body.data.packs.map((x) => x.id), ['p2']);
});

test('the alert stream sends each listener only the alerts it may see', async (t) => {
  let deliver = null;
  const alerts = {
    status: async () => ({ events: true, talk: false }), isIsup: () => true,
    hub: { subscribe: (fn) => { deliver = fn; return () => {}; }, recent: () => [] },
  };
  const routes = guardRoutes(alertRoutes({ store, alerts }), { contexts: userContexts() });
  const res = await call(routes, 'GET', '/api/alerts/stream');
  t.after(() => res.req.emit('close'));
  assert.equal(res.statusCode, 200);
  deliver({ id: 1, nvrId: SHOP, cameraNo: 1 });
  deliver({ id: 2, nvrId: SHOP, cameraNo: 2 });
  deliver({ id: 3, nvrId: DEPOT, cameraNo: 1 });
  const sent = res.written.filter((w) => w.startsWith('event: alert'));
  assert.equal(sent.length, 1);
  assert.match(sent[0], /"id":1/);
});

/** A list repository double with a version and If-Match, as the JSON and Postgres ones behave. */
function listRepo(items) {
  let list = items; let version = 1;
  return {
    version: async () => version, list: async () => list,
    replace: async (next, { ifMatch }) => {
      if (ifMatch !== null && ifMatch !== version) throw Object.assign(new Error('changed'), { code: 'VERSION_CONFLICT' });
      list = next; version += 1; return list;
    },
  };
}

const TILE = (nvrId, cameraNo) => ({ nvrId, cameraNo });

test('views: hidden tiles come back empty, and a save keeps them where they were', async () => {
  const views = listRepo([{ id: 'v1', name: 'Front', layout: 4, tiles: [TILE(SHOP, 1), TILE(SHOP, 2), null, TILE(DEPOT, 1)] }]);
  const routes = guardRoutes(buildRoutes({ store, service, media, views }), { contexts: userContexts() });
  const got = await call(routes, 'GET', '/api/views');
  assert.equal(got.statusCode, 200, JSON.stringify(got.body));
  assert.deepEqual(got.body.data.views[0].tiles, [TILE(SHOP, 1), null, null, null]);

  const renamed = { ...got.body.data.views[0], name: 'Front door' };
  const saved = await call(routes, 'PUT', '/api/views', { views: [renamed] }, { 'if-match': '"1"' });
  assert.equal(saved.statusCode, 200, JSON.stringify(saved.body));
  const stored = await views.list();
  assert.equal(stored[0].name, 'Front door');
  assert.deepEqual(stored[0].tiles, [TILE(SHOP, 1), TILE(SHOP, 2), null, TILE(DEPOT, 1)], 'the hidden tiles are kept');

  const overwrite = { ...renamed, tiles: [TILE(SHOP, 1), TILE(SHOP, 1), null, null] };
  const refused = await call(routes, 'PUT', '/api/views', { views: [overwrite] }, { 'if-match': '"2"' });
  assert.equal(refused.statusCode, 403);
  const dropped = await call(routes, 'PUT', '/api/views', { views: [] }, { 'if-match': '"2"' });
  assert.equal(dropped.statusCode, 403, 'a view with hidden tiles cannot be deleted by someone who cannot see them');
  const addsHidden = await call(routes, 'PUT', '/api/views', { views: [renamed, { id: 'v2', name: 'X', layout: 1, tiles: [TILE(DEPOT, 1)] }] }, { 'if-match': '"2"' });
  assert.equal(addsHidden.statusCode, 403);
});

test('tours: steps at hidden recorders are left out; an unchanged tour keeps them, a changed one is refused', async () => {
  const { tourRoutes } = await import('../src/web/tour-routes.js');
  const tours = listRepo([{ id: 't1', name: 'Night', secs: 20, skipOffline: true, steps: [{ kind: 'recorder', id: SHOP }, { kind: 'recorder', id: DEPOT }] }]);
  const routes = guardRoutes(tourRoutes({ tours, views: null, store }), { contexts: userContexts() });
  const got = await call(routes, 'GET', '/api/tours');
  assert.equal(got.statusCode, 200, JSON.stringify(got.body));
  assert.deepEqual(got.body.data.tours[0].steps, [{ kind: 'recorder', id: SHOP }]);

  const same = await call(routes, 'PUT', '/api/tours', { tours: got.body.data.tours }, { 'if-match': '"1"' });
  assert.equal(same.statusCode, 200, JSON.stringify(same.body));
  assert.equal((await tours.list())[0].steps.length, 2, 'the hidden step is kept');

  const changed = { ...got.body.data.tours[0], secs: 30 };
  assert.equal((await call(routes, 'PUT', '/api/tours', { tours: [changed] }, { 'if-match': '"2"' })).statusCode, 403);
});

test('the alert stream judges its listener again every 30 s and ends once they are signed out', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let deliver = null;
  let signedIn = true;
  const alerts = {
    status: async () => ({ events: true, talk: false }), isIsup: () => true,
    hub: { subscribe: (fn) => { deliver = fn; return () => { deliver = null; }; }, recent: () => [] },
  };
  const contexts = {
    forRequest: async () => (signedIn ? (await userContexts().forRequest()) : Object.freeze({ principal: { kind: 'anonymous' }, can: () => DENIED })),
  };
  const routes = guardRoutes(alertRoutes({ store, alerts }), { contexts });
  const res = await call(routes, 'GET', '/api/alerts/stream');
  t.after(() => res.req.emit('close'));
  assert.equal(res.statusCode, 200);
  signedIn = false;
  t.mock.timers.tick(30_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(res.writableFinished, true, 'the stream ended');
  assert.equal(deliver, null, 'unsubscribed from the hub');
});

test('the alert stream ends within 30 s once alerts.view is taken away or the sign-in changes, and follows a narrowed grant', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const held = { cameras: new Set([1, 2]), sessionId: 's-ann' };
  const narrowing = (perm, ref) => (perm === 'alerts.view' && ref?.type === 'camera' && ref.recorderId === SHOP && held.cameras.has(ref.cameraNo)
    ? { allow: true, obligations: {} } : DENIED);
  const contexts = { forRequest: async () => userContexts(held.sessionId, narrowing).forRequest() };
  const open = async () => {
    let deliver = null;
    const alerts = {
      status: async () => ({ events: true, talk: false }), isIsup: () => true,
      hub: { subscribe: (fn) => { deliver = fn; return () => { deliver = null; }; }, recent: () => [] },
    };
    const res = await call(guardRoutes(alertRoutes({ store, alerts }), { contexts }), 'GET', '/api/alerts/stream');
    t.after(() => res.req.emit('close'));
    assert.equal(res.statusCode, 200);
    return { res, send: (a) => deliver?.(a), subscribed: () => deliver !== null };
  };
  const tick = async () => { t.mock.timers.tick(30_000); await new Promise((r) => setImmediate(r)); };

  const a = await open();
  held.cameras = new Set([1]);
  await tick();
  a.send({ id: 7, nvrId: SHOP, cameraNo: 2 });
  a.send({ id: 8, nvrId: SHOP, cameraNo: 1 });
  assert.deepEqual(a.res.written.filter((w) => w.startsWith('event: alert')).map((w) => /id: (\d+)/.exec(w)[1]), ['8'], 'camera 2 is no longer sent');
  held.cameras = new Set();
  await tick();
  assert.equal(a.res.writableFinished, true, 'no alerts.view anywhere: the stream ended');
  assert.equal(a.subscribed(), false);

  held.cameras = new Set([1]);
  const b = await open();
  held.sessionId = 's-someone-else';
  await tick();
  assert.equal(b.res.writableFinished, true, 'another sign-in on the same connection: the stream ended');
});

test('a guest link with live.view on one camera gets the camera list with just that camera', async () => {
  const guestCan = (perm, ref) => (perm === 'live.view' && ref?.type === 'camera' && ref.recorderId === SHOP && ref.cameraNo === 1
    ? { allow: true, obligations: {} } : DENIED);
  const guest = { forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'guest', shareLink: { id: 'l1' } }), snap: { org: { id: 'o1' }, tree },
    requestId: 'r1', ip: '127.0.0.1', policyVersion: 'v', can: judge(guestCan),
  }) };
  const listCameras = async () => [1, 2].map((cameraNo) => ({ cameraNo, name: `Cam ${cameraNo}`, main: { id: `${cameraNo}01` }, sub: { id: `${cameraNo}02` } }));
  const routes = guardRoutes(buildRoutes({ store, service: { ...service, listCameras, streamAddress: async () => null }, media, ptz }), { contexts: guest });
  const res = await call(routes, 'GET', `/api/nvrs/${SHOP}/cameras`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.cameras.map((c) => c.cameraNo), [1]);
});
