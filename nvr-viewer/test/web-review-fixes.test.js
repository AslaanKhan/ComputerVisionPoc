// Security review fixes 4, 5 and later: what lists tell a principal about recorders it holds only a little of.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { guardRoutes } from '../src/web/access.js';
import { previewRoutes } from '../src/web/preview-routes.js';
import { buildRoutes } from '../src/web/routes.js';
import { evidenceRoutes } from '../src/web/evidence-routes.js';
import { buildCertificate } from '../src/evidence/certificate.js';
import { createRequestContexts } from '../src/web/context.js';

const SHOP = 'aaaaaaaa';
const DEPOT = 'bbbbbbbb';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const ALLOW = Object.freeze({ allow: true, obligations: {} });
const tree = {
  sites: [{ id: 'site-1', timeZone: 'UTC' }],
  recorders: [{ id: 'r-shop', publicId: SHOP, siteId: 'site-1' }, { id: 'r-depot', publicId: DEPOT, siteId: 'site-1' }],
  cameras: [{ id: 'c1', recorderId: 'r-shop', cameraNo: 1 }, { id: 'c2', recorderId: 'r-depot', cameraNo: 1 }],
};
const camNo = (ref) => tree.cameras.find((c) => c.id === ref.cameraId)?.cameraNo;
const recOf = (ref) => tree.cameras.find((c) => c.id === ref.cameraId)?.recorderId === 'r-shop' ? SHOP : DEPOT;
/** can() as the policy answers it: `rights` holds "perm@recorder" and "perm@recorder#camera". */
const judge = (rights) => (perm, ref) => {
  if (!ref) return rights.has(perm) ? ALLOW : DENIED;
  if (ref.type === 'org') return rights.has(`${perm}@org`) ? ALLOW : DENIED;
  const rec = ref.cameraId ? recOf(ref) : (tree.recorders.find((r) => r.id === ref.recorderId)?.publicId ?? ref.recorderId);
  const key = ref.type === 'camera' ? `${perm}@${rec}#${ref.cameraNo ?? camNo(ref)}` : `${perm}@${rec}`;
  return rights.has(key) ? ALLOW : DENIED;
};
const contextsOf = (rights, principal = { kind: 'user', userId: 'u1', sessionId: 's1' }) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze(principal), snap: { org: { id: 'o1' }, tree }, requestId: 'r1', ip: '127.0.0.1',
    policyVersion: 'v', can: judge(new Set(rights)),
  }),
});

async function call(routes, method, path, body) {
  const url = new URL(`http://localhost${path}`);
  const route = routes.find((r) => r.method === method && r.pattern.test(url.pathname));
  assert.ok(route, `${method} ${path}`);
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0, body: null, headersSent: false, setHeader() {},
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; },
  });
  const { Readable } = await import('node:stream');
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = Object.assign(Readable.from(text ? [Buffer.from(text)] : []), { headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  return res;
}

test('GET /api/previews lists only the recorders the caller sees pictures of; the disk use is for diagnostics', async () => {
  const previews = {
    store: { usage: () => ({ files: 9, bytes: 999 }) }, settings: { everySecs: 60, keepDays: 7, maxMb: 100 },
    scheduler: { status: () => [{ id: SHOP, running: true }, { id: DEPOT, running: true }] },
  };
  const findNvr = async () => null;
  const viewer = await call(guardRoutes(previewRoutes({ findNvr, previews }), { contexts: contextsOf(['previews.view@aaaaaaaa#1']) }), 'GET', '/api/previews');
  assert.equal(viewer.statusCode, 200, JSON.stringify(viewer.body));
  assert.deepEqual(viewer.body.data.recorders.map((r) => r.id), [SHOP]);
  assert.equal(viewer.body.data.bytes, undefined, 'the server-wide disk use is not told');
  const staff = await call(guardRoutes(previewRoutes({ findNvr, previews }), { contexts: contextsOf(['previews.view@aaaaaaaa#1', 'platform.diagnostics']) }), 'GET', '/api/previews');
  assert.equal(staff.body.data.bytes, 999);
});

const FULL = Object.freeze({
  id: SHOP, name: 'Shop', vendor: 'hikvision', deviceKind: 'recorder', host: '192.0.2.9', httpPort: 80, rtspPort: 554, sdkPort: 25001,
  useHttps: false, username: 'admin', password: 'secret', registrationId: 'DEV-1', isupKey: 'k', tlsPin: 'ab', tlsWaiting: [{ ip: '1.2.3.4' }],
  createdAt: 't0', updatedAt: 't1',
});
const store = { list: async () => [FULL], get: async () => FULL };
const media = { status: () => ({ running: true }) };
const listAs = async (rights) => (await call(guardRoutes(buildRoutes({ store, service: {}, media }), { contexts: contextsOf(rights) }), 'GET', '/api/nvrs')).body.data;
const CONNECTION = ['host', 'httpPort', 'rtspPort', 'sdkPort', 'useHttps', 'username', 'registrationId', 'deviceId', 'tlsPin', 'tlsWaiting', 'hasIsupKey'];

test('GET /api/nvrs: a camera-only viewer gets the recorder\'s name and kind, never how it is reached', async () => {
  const [nvr] = await listAs(['recorders.read@aaaaaaaa#1', 'live.view@aaaaaaaa#1']); // a camera grant
  assert.deepEqual(Object.keys(nvr).sort(), ['connection', 'deviceKind', 'id', 'name', 'siteId', 'updatedAt', 'uuid', 'vendor']);
  assert.equal(nvr.connection, 'direct');
});

test('GET /api/nvrs: recorders.read without recorders.manage gets no connection details; a manager gets them', async () => {
  const [reader] = await listAs(['recorders.read@aaaaaaaa']);
  for (const field of CONNECTION) assert.equal(reader[field], undefined, field);
  assert.equal(reader.name, 'Shop');
  const [manager] = await listAs(['recorders.read@aaaaaaaa', 'recorders.manage@aaaaaaaa']);
  assert.equal(manager.host, '192.0.2.9');
  assert.equal(manager.registrationId, 'DEV-1');
  assert.equal(manager.password, undefined);
  assert.equal(manager.isupKey, undefined);
});

const CLIP_ID = `rec_${SHOP}_1_20261222T100000_abcdef`;
function packWorld() {
  const made = [];
  const packs = { create: async (spec) => { made.push(spec); return { id: 'ev_1', state: 'waiting' }; } };
  return { made, packs };
}

test('evidence: a signed-in user is the exporter (name and email), whatever the page typed', async () => {
  const { made, packs } = packWorld();
  const whoIs = async (userId) => (userId === 'u1' ? { displayName: 'Ann Lee', email: 'ann@example.com' } : null);
  const routes = guardRoutes(evidenceRoutes({ store, packs, whoIs }), { contexts: contextsOf(['evidence.create@aaaaaaaa#1']) });
  const res = await call(routes, 'POST', `/api/clips/${CLIP_ID}/evidence`, { exportedBy: 'Someone else' });
  assert.equal(res.statusCode, 202, JSON.stringify(res.body));
  assert.equal(made[0].exportedBy, 'Ann Lee <ann@example.com>');
  assert.equal(made[0].exportedByVerified, true);
});

test('evidence: with sign-in off the typed name is kept, and the certificate says it is not verified', async () => {
  const { made, packs } = packWorld();
  const routes = guardRoutes(evidenceRoutes({ store, packs }), { contexts: createRequestContexts() });
  await call(routes, 'POST', `/api/clips/${CLIP_ID}/evidence`, { exportedBy: 'PC Jane' });
  assert.equal(made[0].exportedBy, 'PC Jane');
  assert.equal(made[0].exportedByVerified, false);
  const input = { packId: 'ev_1', appVersion: '1', exportedAt: new Date(0), recorder: {}, camera: { number: 1 },
    requested: {}, contained: {}, files: [], watermark: { applied: false, lines: [] } };
  assert.match(buildCertificate({ ...input, exportedBy: 'PC Jane', exportedByVerified: false }).exportedByNote, /not verified/);
  const verified = buildCertificate({ ...input, exportedBy: 'Ann Lee <ann@example.com>', exportedByVerified: true }).exportedByNote;
  assert.match(verified, /signed-in account/);
  assert.doesNotMatch(verified, /no user accounts/);
});
