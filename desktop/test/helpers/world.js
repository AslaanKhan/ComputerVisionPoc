// A small stand-in for our server and for the engine on this PC, and a gateway between them. Each
// side records what it was asked, so a test can say where a request went.
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createBackend } from '../../src/gateway/backend.js';
import { createCookieJar } from '../../src/gateway/cookie-jar.js';
import { createGateway, TOKEN_COOKIE } from '../../src/gateway/gateway.js';
import { validateViews } from '../../../nvr-viewer/src/views.js';
import { validateTours } from '../../../nvr-viewer/src/tours.js';

export const S1 = 'aaaa0001'; // on our server only
export const S2 = 'aaaa0002'; // on our server, and the same device as L2
export const L1 = 'bbbb0001'; // on this PC only
export const L2 = 'bbbb0002';
const SERIALS = { [S1]: 'SERIAL-ONE', [S2]: 'SERIAL-TWO', [L1]: 'SERIAL-THREE', [L2]: 'serial-two' };
export const SESSION = '__Host-nvr_sid=made-up-session';

const envelope = (data) => ({ success: true, data, error: null });
const body = async (req) => { let t = ''; for await (const c of req) t += c; return t ? JSON.parse(t) : {}; };

/** One HTTP server answering `routes` ("METHOD path" -> data or (ctx) => [status, json]); sockets answer with their name. */
export async function startSide(name, routes, { needsSession = false } = {}) {
  const asked = [];
  const sockets = new Set();
  const state = { headers: {}, socketsRefused: false };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const entry = { method: req.method, path: url.pathname, search: url.search, headers: req.headers, body: await body(req) };
    asked.push(entry);
    const send = (status, json, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...state.headers, ...headers }); res.end(json === null ? '' : JSON.stringify(json)); };
    if (needsSession && !url.pathname.startsWith('/api/auth/') && !String(req.headers.cookie).includes(SESSION)) {
      return send(401, { success: false, data: null, error: 'Sign in to continue.', code: 'UNAUTHENTICATED' });
    }
    const route = routes[`${req.method} ${url.pathname}`];
    if (route === undefined) return send(404, { success: false, data: null, error: 'Not found.', code: 'NOT_FOUND' });
    if (typeof route !== 'function') return send(200, envelope(route));
    const [status, json, headers] = await route(entry);
    return send(status, status < 400 && json !== null ? envelope(json) : json, headers);
  });
  server.on('upgrade', (req, socket) => {
    asked.push({ method: 'WS', path: req.url, headers: req.headers });
    socket.on('error', () => {});
    sockets.add(socket);
    if (state.socketsRefused) { socket.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n'); return; }
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const text = Buffer.from(state.says ?? name);
    socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  const close = () => { sockets.forEach((s) => s.destroy()); server.closeAllConnections(); return new Promise((r) => { server.close(r); }); };
  return { base: `http://127.0.0.1:${server.address().port}/`, asked, close, routes, state, paths: () => asked.map((a) => `${a.method} ${a.path}`) };
}

export const OWNER_DOC = Object.freeze({
  version: 'v1', mode: 'member', org: { id: 'org1' }, support: null, features: { 'live.view': true }, featureWhyOff: {}, platformPerms: [],
  orgPerms: ['live.view', 'live.hd', 'playback.view', 'recorders.manage', 'views.manage'], recorderPerms: {}, cameraPerms: {},
  constraints: { until: null, playbackMaxDays: null },
});
const overview = (id) => ({ device: { serialNumber: SERIALS[id] } });
const camera = (id, extra = {}) => ({ cameraNo: 1, name: 'Door', main: { id: '101', stream: `nvr_${id}_101` }, mayWatch: true, mayPlay: true, ...extra });

export function serverRoutes(doc = OWNER_DOC) {
  return {
    'POST /api/auth/sign-in': () => [200, { next: 'done' }, { 'set-cookie': [`${SESSION}; Path=/; Max-Age=3600; HttpOnly; Secure`] }],
    'POST /api/auth/sign-out': () => [204, null, { 'set-cookie': ['__Host-nvr_sid=; Path=/; Max-Age=0'] }],
    'GET /api/me': { user: { id: 'u1', email: 'someone@example.com' }, orgs: [], capabilities: doc },
    'GET /api/me/capabilities': doc,
    'GET /api/status': { media: { running: true }, isup: { enabled: true, port: 7660 } },
    'GET /api/nvrs': [{ id: S1, name: 'Far', updatedAt: '1' }, { id: S2, name: 'Office', updatedAt: '1' }],
    [`GET /api/nvrs/${S1}/overview`]: overview(S1), [`GET /api/nvrs/${S2}/overview`]: overview(S2),
    [`GET /api/nvrs/${S2}/health`]: { status: 'offline', from: 'server' }, [`GET /api/nvrs/${S1}/health`]: { status: 'online', from: 'server' },
    [`GET /api/nvrs/${S2}/cameras`]: { cameras: [camera(S2, { uuid: 'uuid-1' })], from: 'server' },
    [`GET /api/nvrs/${S2}/recordings`]: { from: 'server' }, [`GET /api/nvrs/${S2}/snapshot/101`]: { from: 'server' },
    [`GET /api/nvrs/${S2}/settings`]: { from: 'server' },
    'GET /api/views': { views: [], version: 3 },
    'GET /api/clips': { available: true, clips: [{ id: `rec_${S1}_1_20260101T000000_abcdef` }] },
  };
}

export function engineRoutes() {
  return {
    'GET /api/status': { media: { running: true } },
    'GET /api/nvrs': [{ id: L1, name: 'Shed', updatedAt: '1', host: '192.168.1.9' }, { id: L2, name: 'Office here', updatedAt: '1' }],
    [`GET /api/nvrs/${L1}/overview`]: overview(L1), [`GET /api/nvrs/${L2}/overview`]: overview(L2),
    [`GET /api/nvrs/${L2}/health`]: { status: 'online', from: 'engine' }, [`GET /api/nvrs/${L1}/health`]: { status: 'online', from: 'engine' },
    [`GET /api/nvrs/${L2}/cameras`]: { cameras: [camera(L2)], from: 'engine' }, [`GET /api/nvrs/${L1}/cameras`]: { cameras: [camera(L1)], from: 'engine' },
    [`GET /api/nvrs/${L2}/recordings`]: { from: 'engine' }, [`GET /api/nvrs/${L2}/snapshot/101`]: { from: 'engine' },
    [`GET /api/nvrs/${L2}/playback/nvr_${L2}_pb_1_1790000000_abcdef`]: { from: 'engine' },
    'POST /api/nvrs': ({ body: b }) => [201, { id: 'bbbb0003', name: b.name }],
    'GET /api/clips': { available: false, clips: [{ id: `rec_${L1}_1_20260101T000000_abcdef` }] },
    [`DELETE /api/clips/rec_${L1}_1_20260101T000000_abcdef`]: { from: 'engine' },
  };
}

/** A signed-in app: server, engine and gateway, all on this computer's loopback. */
export async function startWorld(t, { doc = OWNER_DOC, engineOn = true, signIn = true, waitForEngine = false, values = {}, rightsMs } = {}) {
  const server = await startSide('server', serverRoutes(doc), { needsSession: true });
  const engine = await startSide('engine', engineRoutes());
  const saved = new Map(Object.entries(values));
  const memory = { get: (k) => saved.get(k), set: (k, v) => { if (v === undefined) saved.delete(k); else saved.set(k, structuredClone(v)); } };
  const jar = createCookieJar({ onChange: (c) => memory.set('cookies', c) });
  const serverBackend = createBackend({ base: server.base, name: 'Our server', jar, timeoutMs: 2000 });
  const engineBackend = createBackend({ base: engine.base, name: 'The engine', headers: { 'x-nvr-proxy-secret': 's' }, timeoutMs: 2000 });
  const running = { engine: engineOn && !waitForEngine };
  const gateway = createGateway({
    server: serverBackend, jar, engine: () => (running.engine ? engineBackend : null), waitForEngine, memory, info: () => ({ version: '1.0.0', serverUrl: 'https://example.test/nvr/' }),
    serveFile: async (res, p) => { if (p !== '/') return false; res.writeHead(200).end('page'); return true; },
    validators: { views: validateViews, tours: validateTours }, rightsMs,
  });
  const port = await gateway.listen();
  const call = async (method, path, { body: b, headers = {}, cookie = `${TOKEN_COOKIE}=${gateway.token}` } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { ...(cookie ? { cookie } : {}), ...(b === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: b === undefined ? undefined : JSON.stringify(b),
    });
    const text = await res.text();
    let json = null; try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, headers: res.headers, json, data: json?.data, text };
  };
  /** Opens a live stream through the gateway; answers which side sent the video, or the refusal. */
  const live = (src, { cookie = `${TOKEN_COOKIE}=${gateway.token}` } = {}) => new Promise((resolve) => {
    const req = http.request({ host: '127.0.0.1', port, path: `/media/api/ws?src=${src}`, headers: { cookie, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'AAAAAAAAAAAAAAAAAAAAAA==', 'sec-websocket-version': '13' } });
    req.on('response', (res) => { res.resume(); resolve(`refused ${res.statusCode}`); });
    req.on('error', () => resolve('error'));
    req.on('upgrade', (res, socket, head) => {
      let got = Buffer.from(head);
      const done = () => { if (got.length > 2 && got.length >= 2 + got[1]) { resolve(got.subarray(2, 2 + got[1]).toString()); socket.destroy(); } };
      socket.on('data', (c) => { got = Buffer.concat([got, c]); done(); });
      done();
    });
    req.end();
  });
  t.after(async () => { await gateway.close(); serverBackend.close(); engineBackend.close(); await server.close(); await engine.close(); });
  if (signIn) {
    await call('POST', '/api/auth/sign-in', { body: { email: 'someone@example.com', password: 'made-up' } });
    await call('GET', '/api/me');
    await call('GET', '/api/nvrs');
    if (running.engine) for (let i = 0; i < 100 && !gateway.pairing.isDirect(S2); i += 1) await new Promise((r) => { setTimeout(r, 10); });
  }
  const startEngine = () => { running.engine = true; return gateway.engineStarted(); };
  return { server, engine, startEngine, gateway, memory, call, live, port, jar };
}
