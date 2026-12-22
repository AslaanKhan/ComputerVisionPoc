// The org pages need the database ids (API contract audit): GET /api/nvrs items carry `uuid` and `siteId`,
// camera list items carry `uuid`, all from the policy tree. In JSON mode (the legacy principal) the uuid
// is the public id and siteId null. PUT /api/nvrs/:id/site {siteId} moves a recorder to another site of
// the org (sites.moveRecorder: recorders.manage on both sites).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { guardRoutes } from '../src/web/access.js';
import { createRequestContexts } from '../src/web/context.js';
import { buildRoutes } from '../src/web/routes.js';
import { recorderSiteRoutes } from '../src/web/recorder-site-routes.js';
import { TenancyError } from '../src/tenancy/errors.js';

const SHOP = 'aaaaaaaa';
const R_SHOP = '0190a000-0000-7000-8000-000000000001';
const SITE_A = '0190a000-0000-7000-8000-0000000000a1';
const SITE_B = '0190a000-0000-7000-8000-0000000000b1';
const CAM_1 = '0190a000-0000-7000-8000-0000000000c1';
const ALLOW = Object.freeze({ allow: true, obligations: {} });

const tree = {
  sites: [{ id: SITE_A, timeZone: 'UTC' }, { id: SITE_B, timeZone: 'UTC' }],
  recorders: [{ id: R_SHOP, publicId: SHOP, siteId: SITE_A }],
  cameras: [{ id: CAM_1, recorderId: R_SHOP, cameraNo: 1 }],
};
const userContexts = () => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'user', userId: 'u1', sessionId: 's1' }), snap: { org: { id: 'o1' }, tree },
    requestId: 'r1', ip: '127.0.0.1', policyVersion: 'v', policyCtx: {}, can: () => ALLOW,
  }),
});

function fakeRes() {
  const res = new EventEmitter();
  return Object.assign(res, {
    statusCode: 0, body: null, headersSent: false,
    setHeader() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; },
  });
}
async function call(routes, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = fakeRes();
  const req = Object.assign(body === undefined ? new EventEmitter() : Readable.from([Buffer.from(JSON.stringify(body))]),
    { headers: { 'content-type': 'application/json', origin: 'http://localhost', host: 'localhost' }, socket: { remoteAddress: '127.0.0.1' } });
  res.req = req;
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

const recorders = [{ id: SHOP, name: 'Shop', vendor: 'hikvision' }];
const store = { list: async () => recorders, get: async (id) => recorders.find((r) => r.id === id) ?? null };
const stream = (id) => ({ id, audio: '' });
const service = {
  listCameras: async () => [{ cameraNo: 1, name: 'Door', main: stream('101'), sub: stream('102') }, { cameraNo: 2, name: 'Yard', main: stream('201'), sub: stream('202') }],
  streamAddress: async () => null, // no stream to register: the list still answers
};
const media = { status: () => ({ running: false }) };
const routesFor = (contexts) => guardRoutes(buildRoutes({ store, service, media }), { contexts });

test('GET /api/nvrs carries each recorder\'s uuid and site from the policy tree', async () => {
  const res = await call(routesFor(userContexts()), 'GET', '/api/nvrs');
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.equal(res.body.data[0].uuid, R_SHOP);
  assert.equal(res.body.data[0].siteId, SITE_A);
});

test('in JSON mode the uuid is the public id and the site is null', async () => {
  const legacy = createRequestContexts({});
  const res = await call(routesFor(legacy), 'GET', '/api/nvrs');
  assert.equal(res.body.data[0].uuid, SHOP);
  assert.equal(res.body.data[0].siteId, null);
});

test('camera list items carry the camera\'s uuid (null when the tree has none)', async () => {
  const res = await call(routesFor(userContexts()), 'GET', `/api/nvrs/${SHOP}/cameras`);
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data.cameras.map((c) => [c.cameraNo, c.uuid]), [[1, CAM_1], [2, null]]);
});

test('PUT /api/nvrs/:id/site moves the recorder through sites.moveRecorder and answers its ids', async () => {
  const moved = [];
  const sites = { moveRecorder: async (actor, recorderId, siteId) => { moved.push({ actor, recorderId, siteId }); return { id: recorderId, siteId }; } };
  const routes = guardRoutes(recorderSiteRoutes({ sites }), { contexts: userContexts() });
  const res = await call(routes, 'PUT', `/api/nvrs/${SHOP}/site`, { siteId: SITE_B });
  assert.equal(res.statusCode, 200, JSON.stringify(res.body));
  assert.deepEqual(res.body.data, { id: SHOP, uuid: R_SHOP, siteId: SITE_B });
  assert.equal(moved[0].recorderId, R_SHOP, 'the service is given the recorder\'s uuid');
  assert.equal(moved[0].actor.principal.userId, 'u1');
});

test('PUT /api/nvrs/:id/site: an unknown recorder is 404, a bad body is VALIDATION with issues, and service refusals pass through', async () => {
  const sites = { moveRecorder: async () => { throw new TenancyError('PERMISSION_DENIED'); } };
  const routes = guardRoutes(recorderSiteRoutes({ sites }), { contexts: userContexts() });
  assert.equal((await call(routes, 'PUT', '/api/nvrs/bbbbbbbb/site', { siteId: SITE_B })).statusCode, 404);
  const bad = await call(routes, 'PUT', `/api/nvrs/${SHOP}/site`, ['x']);
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, 'VALIDATION');
  assert.ok(Array.isArray(bad.body.details.issues), JSON.stringify(bad.body));
  const denied = await call(routes, 'PUT', `/api/nvrs/${SHOP}/site`, { siteId: SITE_B });
  assert.equal(denied.statusCode, 403);
  assert.equal(denied.body.code, 'PERMISSION_DENIED');
});
