// Review fix (2026-12-22): rate limits on the routes that reach a recorder. PTZ: 20 a second per user
// (spec §9.3). The camera list (it asks the recorder and registers every stream with the video server each
// time): 10 at once per person and recorder, then one every 3 s. Over the limit: 429 RATE_LIMITED with
// Retry-After, and the recorder is not asked.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { createRateBuckets } from '../src/web/rate-buckets.js';
import { buildRoutes, PTZ_RATE, CAMERA_LIST_RATE } from '../src/web/routes.js';

test('a bucket: `burst` at once, then `perSecond`; keys are counted apart; Retry-After in whole seconds', () => {
  let at = 0;
  const buckets = createRateBuckets({ perSecond: 2, burst: 3, now: () => at });
  for (let i = 0; i < 3; i += 1) assert.equal(buckets.take('a').allowed, true);
  const over = buckets.take('a');
  assert.deepEqual(over, { allowed: false, retryAfter: 1 });
  assert.equal(buckets.take('b').allowed, true, 'another key has its own bucket');
  at = 500;
  assert.equal(buckets.take('a').allowed, true, 'half a second gives one back at 2 a second');
  assert.equal(buckets.take('a').allowed, false);
});

test('a bucket forgets idle keys beyond its cap, oldest first', () => {
  let at = 0;
  const buckets = createRateBuckets({ perSecond: 1, burst: 1, now: () => at, maxKeys: 2 });
  buckets.take('a'); buckets.take('b'); buckets.take('c');
  assert.equal(buckets.size(), 2);
  assert.equal(buckets.take('a').allowed, true, '"a" was forgotten, so it starts full');
});

const SHOP = 'ab12cd34';
const ALLOW = Object.freeze({ allow: true, obligations: {} });
const recorder = { id: SHOP, name: 'Shop', vendor: 'hikvision' };
const store = { get: async (id) => (id === SHOP ? recorder : null), list: async () => [recorder] };

function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 0, body: null, headersSent: false, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; } });
  return res;
}
const context = (userId) => Object.freeze({ principal: Object.freeze({ kind: 'user', userId, sessionId: `s-${userId}` }),
  snap: { org: { id: 'o1' } }, can: () => ALLOW, requestId: 'r', ip: '127.0.0.1' });

async function call(routes, method, path, userId, body) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  const req = Object.assign(body === undefined ? new EventEmitter() : Readable.from([Buffer.from(JSON.stringify(body))]),
    { headers: body === undefined ? {} : { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });
  const res = fakeRes();
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {}, context: context(userId) });
  return res;
}

test('PTZ: 20 a second per user, then 429 RATE_LIMITED with Retry-After, and the camera is not asked', async (t) => {
  // The clock stands still: on a busy computer 21 calls take over 50 ms, which gives one move back.
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.after(() => mock.timers.reset());
  assert.deepEqual({ ...PTZ_RATE }, { perSecond: 20, burst: 20 });
  let moves = 0;
  const ptz = { move: async () => { moves += 1; return true; }, capabilities: async () => [] };
  const routes = buildRoutes({ store, service: {}, media: { status: () => ({ running: true }) }, ptz });
  const path = `/api/nvrs/${SHOP}/cameras/1/ptz`;
  for (let i = 0; i < 20; i += 1) assert.equal((await call(routes, 'POST', path, 'u-ann', { pan: 0.5, tilt: 0, zoom: 0 })).statusCode, 200);
  const over = await call(routes, 'POST', path, 'u-ann', { pan: 0.5, tilt: 0, zoom: 0 });
  assert.equal(over.statusCode, 429);
  assert.equal(over.body.code, 'RATE_LIMITED');
  assert.ok(Number(over.headers['retry-after']) >= 1);
  assert.equal(moves, 20, 'the 21st never reached the camera');
  assert.equal((await call(routes, 'POST', path, 'u-bo', { pan: 0.5, tilt: 0, zoom: 0 })).statusCode, 200, 'another user is not held back');
});

test('the camera list: 10 at once per person and recorder, then 429 without asking the recorder', async () => {
  assert.deepEqual({ ...CAMERA_LIST_RATE }, { perSecond: 1 / 3, burst: 10 });
  let asked = 0;
  const service = { listCameras: async () => { asked += 1; return []; } };
  const routes = buildRoutes({ store, service, media: { status: () => ({ running: true }), registerStream: async () => true } });
  const path = `/api/nvrs/${SHOP}/cameras`;
  for (let i = 0; i < 10; i += 1) assert.equal((await call(routes, 'GET', path, 'u-ann')).statusCode, 200);
  const over = await call(routes, 'GET', path, 'u-ann');
  assert.equal(over.statusCode, 429);
  assert.equal(over.body.code, 'RATE_LIMITED');
  assert.equal(asked, 10);
  assert.equal((await call(routes, 'GET', path, 'u-bo')).statusCode, 200);
});
