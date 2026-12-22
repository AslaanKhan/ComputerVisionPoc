// Security review fixes: caps that one tenant could use up for every other tenant (live alert listeners,
// the recent alerts kept in memory, talk links). Each now has a per-org cap beside the global one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { createAlertHub, MAX_LISTENERS, MAX_LISTENERS_PER_ORG } from '../src/alerts/alert-hub.js';
import { createTalkProxy, MAX_TALKS_PER_ORG } from '../src/alerts/talk-proxy.js';
import { alertRoutes } from '../src/web/alert-routes.js';

const SHOP = 'aaaaaaaa';
const DEPOT = 'bbbbbbbb';
const recorders = [{ id: SHOP, name: 'Shop', registrationId: 'J1' }, { id: DEPOT, name: 'Depot', registrationId: 'J2' }];
const everyMotion = () => new Map([[SHOP, new Set(['motion'])], [DEPOT, new Set(['motion'])]]);
const newHub = () => createAlertHub({ recorders: () => recorders, enabled: everyMotion, isIsup: () => true });

test('alert listeners: one org may hold only its own share; another org still gets in', () => {
  const hub = newHub();
  const mine = Array.from({ length: MAX_LISTENERS_PER_ORG }, () => hub.subscribe(() => {}, { org: 'o1' }));
  assert.ok(mine.every(Boolean));
  assert.equal(hub.subscribe(() => {}, { org: 'o1' }), null, 'the org is at its cap');
  const other = hub.subscribe(() => {}, { org: 'o2' });
  assert.ok(other, 'another org is not shut out');
  mine[0]();
  assert.ok(hub.subscribe(() => {}, { org: 'o1' }), 'a closed listener frees its place');
});

test('alert listeners: the global cap still holds, whatever the orgs', () => {
  const hub = newHub();
  for (let i = 0; i < MAX_LISTENERS; i += 1) assert.ok(hub.subscribe(() => {}, { org: `o${i}` }));
  assert.equal(hub.subscribe(() => {}, { org: 'fresh' }), null);
  assert.equal(hub.subscribe(() => {}), null, 'no org (sign-in off): the global cap');
});

test('recent alerts: a noisy recorder cannot push another one out, and the caller filter runs before the limit', async () => {
  const hub = newHub();
  await hub.push({ seq: 1, deviceId: 'J2', type: 'motion', state: 'start', channel: 1 });
  for (let i = 2; i < 400; i += 1) await hub.push({ seq: i, deviceId: 'J1', type: 'motion', state: 'pulse', channel: 1 });
  const depotOnly = hub.recent(50, (a) => a.nvrId === DEPOT);
  assert.deepEqual(depotOnly.map((a) => a.id), [`1-${DEPOT}`]);
  const all = hub.recent(50);
  assert.equal(all.length, 50);
  assert.equal(all[0].id, `399-${SHOP}`, 'newest first');
});

/** Calls one of the alert routes' handlers directly, as the guard would after access was granted. */
async function callStream(routes, context) {
  const route = routes.find((r) => r.method === 'GET' && r.pattern.test('/api/alerts/stream'));
  const res = Object.assign(new Readable({ read() {} }), {
    statusCode: 0, headersSent: false, written: [],
    setHeader() {}, writeHead(status) { this.statusCode = status; this.headersSent = true; },
    write(t) { this.written.push(t); return true; },
    end(text) { if (!this.headersSent) this.writeHead(200); this.body = text ? JSON.parse(text) : null; },
  });
  const req = new Readable({ read() {} });
  await route.handler({ req, res, url: new URL('http://x/api/alerts/stream'), params: {}, context });
  return { res, req };
}

test('GET /api/alerts/stream subscribes in the caller\'s org, and its cap answers 429', async () => {
  const asked = [];
  const hub = { subscribe: (fn, opts) => { asked.push(opts); return null; }, recent: () => [] };
  const alerts = { isIsup: () => true, status: async () => ({ events: true, talk: false }), hub };
  const routes = alertRoutes({ store: { list: async () => recorders, get: async () => null }, alerts });
  const context = { principal: { kind: 'user', userId: 'u1' }, orgId: 'o1', snap: { org: { id: 'o1' } }, can: () => ({ allow: true }) };
  const { res } = await callStream(routes, context);
  assert.equal(res.statusCode, 429);
  assert.deepEqual(asked, [{ org: 'o1' }]);
});

/** An HTTP server whose talk upgrades go to the proxy, each tagged with the org given in the URL's ?org=. */
async function talkServer(gatewayPort) {
  const proxy = createTalkProxy({ wsUrl: `ws://127.0.0.1:${gatewayPort}`, token: 'gw', handshakeMs: 2000,
    findRecorder: (id) => ({ id, registrationId: `R${id}` }), canTalk: () => true });
  const server = http.createServer((req, res) => res.end());
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    proxy.handleUpgrade(req, socket, head, url, { org: url.searchParams.get('org') });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { proxy, server, port: server.address().port };
}

function upgrade(port, nvrId, org) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write([
      `GET /api/nvrs/${nvrId}/talk/1?org=${org} HTTP/1.1`, `Host: 127.0.0.1:${port}`, 'Upgrade: websocket', 'Connection: Upgrade',
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', 'Sec-WebSocket-Version: 13', '', ''].join('\r\n')));
    let got = '';
    socket.on('data', (d) => { got += d.toString('latin1'); if (got.includes('\r\n\r\n')) resolve({ text: got, socket }); });
    socket.on('close', () => resolve({ text: got, socket }));
    socket.on('error', reject);
  });
}

test('talk: at most MAX_TALKS_PER_ORG links per org, while another org can still talk', async () => {
  const gateway = net.createServer((s) => s.once('data', () => s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n')));
  await new Promise((r) => gateway.listen(0, '127.0.0.1', r));
  const t = await talkServer(gateway.address().port);
  const open = [];
  try {
    for (let i = 0; i < MAX_TALKS_PER_ORG; i += 1) {
      const link = await upgrade(t.port, `0000000${i}`, 'o1');
      open.push(link.socket);
      assert.match(link.text, /^HTTP\/1\.1 101/);
    }
    const over = await upgrade(t.port, 'c0ffee09', 'o1');
    open.push(over.socket);
    assert.match(over.text, /^HTTP\/1\.1 429/, 'the org is at its cap');
    const other = await upgrade(t.port, 'c0ffee10', 'o2');
    open.push(other.socket);
    assert.match(other.text, /^HTTP\/1\.1 101/, 'another org can still talk');
  } finally {
    open.forEach((s) => s.destroy());
    gateway.close();
    t.server.closeAllConnections();
    t.server.close();
  }
});

test('a judged media upgrade names the caller\'s org (the talk cap counts against it); sign-in off names none', async () => {
  const { createMediaAccess } = await import('../src/web/media-access.js');
  const { createSessionOwners } = await import('../src/web/list-filter.js');
  const contextOf = (kind) => ({ forRequest: async () => ({ principal: { kind, userId: 'u1', sessionId: 's1' },
    snap: { org: { id: 'o1' }, entitlements: new Map([['limit.concurrentStreams', { enabled: true, limit: null }]]) }, can: () => ({ allow: true, obligations: {} }) }) });
  const talkUrl = new URL(`http://x/api/nvrs/${SHOP}/talk/1`);
  const req = { headers: {}, socket: {} };
  assert.equal((await createMediaAccess({ contexts: contextOf('user'), owners: createSessionOwners() }).judge(req, talkUrl)).org, 'o1');
  assert.equal((await createMediaAccess({ contexts: contextOf('legacy'), owners: createSessionOwners() }).judge(req, talkUrl)).org ?? null, null);
});
