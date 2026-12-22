// Review fix (2026-12-22): NVR_APP_BLOCK_PRIVATE_TARGETS=1 (off by default, so self-hosted use on a LAN is
// unchanged). When on, adding, editing or testing a recorder refuses an address on a private network (10/8,
// 172.16/12, 192.168/16, 100.64/10, fc00::/7) or back into the server, after DNS resolution, for every org but
// the platform org. A recorder that dials in (ISUP, Auto Connect) has no address and is never refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { blockPrivateRecorders, privateTargetProblem } from '../src/recorder-address.js';
import { buildRoutes } from '../src/web/routes.js';

/** A DNS lookup that knows a few names. */
const NAMES = { 'cam.example.com': ['203.0.113.10'], 'lan.example.com': ['203.0.113.11', '10.0.0.5'], 'six.example.com': ['fd12::5'] };
const lookup = async (name) => {
  if (!NAMES[name]) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
  return NAMES[name].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
};

test('the setting is on only for "1"', () => {
  assert.equal(blockPrivateRecorders({}), false);
  assert.equal(blockPrivateRecorders({ NVR_APP_BLOCK_PRIVATE_TARGETS: '0' }), false);
  assert.equal(blockPrivateRecorders({ NVR_APP_BLOCK_PRIVATE_TARGETS: '1' }), true);
});

test('private, carrier-grade NAT and unique-local addresses are refused, as literals and after DNS', async () => {
  for (const host of ['10.1.2.3', '172.16.0.9', '172.31.255.1', '192.168.1.64', '100.64.0.1', '100.127.255.254', 'fd00::1', '::ffff:192.168.1.5']) {
    assert.match(await privateTargetProblem(host, { lookup }), /private network/, host);
  }
  for (const host of ['203.0.113.7', '172.32.0.1', '100.128.0.1', '2001:db8::1', 'cam.example.com', '']) {
    assert.equal(await privateTargetProblem(host, { lookup }), '', host);
  }
  assert.match(await privateTargetProblem('lan.example.com', { lookup }), /private network/, 'any of its addresses');
  assert.match(await privateTargetProblem('six.example.com', { lookup }), /private network/);
  assert.match(await privateTargetProblem('nowhere.example.com', { lookup }), /could not be found/);
});

test('a name that resolves back into the server is refused too (not only the literal)', async () => {
  const local = async () => [{ address: '127.0.0.1', family: 4 }];
  assert.match(await privateTargetProblem('localtest.example', { lookup: local }), /own address/);
  const meta = async () => [{ address: '169.254.169.254', family: 4 }];
  assert.match(await privateTargetProblem('meta.example', { lookup: meta }), /link-local/);
});

const ALLOW = Object.freeze({ allow: true, obligations: {} });
function fakeRes() {
  const res = new EventEmitter();
  Object.assign(res, { statusCode: 0, body: null, headersSent: false, setHeader() {},
    writeHead(status) { this.statusCode = status; this.headersSent = true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; } });
  return res;
}
async function testConnection(routes, orgKind, body) {
  const route = routes.find((r) => r.method === 'POST' && r.pattern.test('/api/nvrs/test'));
  const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), { headers: { 'content-type': 'application/json' }, socket: { remoteAddress: '127.0.0.1' } });
  const res = fakeRes();
  const context = Object.freeze({ principal: { kind: 'user', userId: 'u1' }, snap: { org: { id: 'o1', kind: orgKind } }, can: () => ALLOW, requestId: 'r' });
  await route.handler({ req, res, url: new URL('http://localhost/api/nvrs/test'), params: {}, context });
  return res;
}

test('the routes: refused for a customer org with the setting on; the platform org and the setting off are unchanged', async () => {
  const tested = [];
  const service = { testConnection: async (nvr) => { tested.push(nvr.host); return { ok: true }; } };
  const store = { list: async () => [], get: async () => null };
  const media = { status: () => ({ running: true }) };
  const lan = { name: 'Shop', vendor: 'hikvision', host: '192.168.1.64', username: 'admin', password: 'pw' };

  const on = buildRoutes({ store, service, media, blockPrivateTargets: true, lookupHost: lookup });
  const refused = await testConnection(on, 'business', lan);
  assert.equal(refused.statusCode, 400);
  assert.equal(refused.body.code, 'VALIDATION');
  assert.ok(refused.body.details.some((d) => /^host: .*private network/.test(d)), JSON.stringify(refused.body.details));
  assert.equal((await testConnection(on, 'business', { ...lan, host: 'lan.example.com' })).statusCode, 400, 'after DNS');
  assert.equal((await testConnection(on, 'platform', lan)).statusCode, 200, 'the platform org may');
  assert.equal((await testConnection(on, 'business', { ...lan, host: 'cam.example.com' })).statusCode, 200);

  const off = buildRoutes({ store, service, media, blockPrivateTargets: false, lookupHost: lookup });
  assert.equal((await testConnection(off, 'business', lan)).statusCode, 200, 'off: a LAN recorder as today');
  assert.deepEqual(tested, ['192.168.1.64', 'cam.example.com', '192.168.1.64']);
});
