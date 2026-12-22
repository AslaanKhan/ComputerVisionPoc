// GET /api/clips/:clip/file (spec §9.3): exports.download (?download=1) or exports.read (inline play), judged
// on the clip itself, a leaf under its camera. A clip guest link holds exports.download on its own clip
// only: it may play and download that clip, and nothing else.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { guardRoutes } from '../src/web/access.js';
import { clipRoutes } from '../src/web/clip-routes.js';

const SHOP = 'aaaaaaaa';
const MINE = `rec_${SHOP}_1_20261221T100000_abcdef`;
const OTHER = `rec_${SHOP}_1_20261221T110000_fedcba`;
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const ALLOW = Object.freeze({ allow: true, obligations: {} });

let dir;
after(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

/** The clip link: exports.download on its own clip (the leaf), nothing on the camera or other clips. */
const linkCan = (perm, ref) => (perm === 'exports.download' && ref?.type === 'clip' && ref.clipId === MINE
  && ref.recorderId === SHOP && ref.cameraNo === 1 ? ALLOW : DENIED);
/** A member with exports.read on the camera (which reaches its clips) and no download right. */
const readerCan = (perm, ref) => (perm === 'exports.read' && ref?.recorderId === SHOP && ref.cameraNo === 1 ? ALLOW : DENIED);

const contextsOf = (kind, can) => ({ forRequest: async () => Object.freeze({
  principal: Object.freeze(kind === 'guest' ? { kind, shareLink: { id: 'l1' } } : { kind, userId: 'u1', sessionId: 's1' }),
  snap: { org: { id: 'o1' } }, requestId: 'r', ip: '127.0.0.1', policyVersion: 'v', can,
}) });

async function routesFor(contexts) {
  dir ??= await mkdtemp(path.join(tmpdir(), 'nvr-clip-link-'));
  const file = path.join(dir, 'clip.mp4');
  await writeFile(file, Buffer.alloc(16, 1));
  const clips = { file: async () => ({ path: file, size: 16 }), status: async () => null, stopAll: async () => undefined };
  return guardRoutes(clipRoutes({ store: { get: async () => null, list: async () => [] }, service: {}, clips }), { contexts });
}

async function get(routes, pathname) {
  const url = new URL(`http://localhost${pathname}`);
  const route = routes.find((r) => r.method === 'GET' && r.pattern.test(url.pathname));
  const res = new EventEmitter();
  const chunks = [];
  Object.assign(res, { statusCode: 0, headersSent: false, headers: {},
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, getHeader(k) { return this.headers[k.toLowerCase()]; },
    writeHead(s, h) { this.statusCode = s; this.headersSent = true; Object.assign(this.headers, h ?? {}); return this; },
    write(c) { chunks.push(Buffer.from(c)); return true; },
    end(c) { if (c) chunks.push(Buffer.from(c)); if (!this.headersSent) this.writeHead(200); this.emit('finish'); } });
  const req = Object.assign(new EventEmitter(), { method: 'GET', url: pathname, headers: {}, socket: { remoteAddress: '127.0.0.1' } });
  res.req = req;
  const done = new Promise((resolve) => res.on('finish', resolve));
  await route.handler({ req, res, url, params: route.pattern.exec(url.pathname).groups ?? {} });
  await Promise.race([done, new Promise((r) => setTimeout(r, 500))]);
  return { status: res.statusCode, body: Buffer.concat(chunks) };
}

test('a clip link plays and downloads its own clip', async () => {
  const routes = await routesFor(contextsOf('guest', linkCan));
  assert.equal((await get(routes, `/api/clips/${MINE}/file`)).status, 200);
  assert.equal((await get(routes, `/api/clips/${MINE}/file?download=1`)).status, 200);
});

test('a clip link reaches no other clip of the same camera', async () => {
  const routes = await routesFor(contextsOf('guest', linkCan));
  const other = await get(routes, `/api/clips/${OTHER}/file?download=1`);
  assert.equal(other.status, 403);
});

test('exports.read plays inline, and download still needs exports.download', async () => {
  const routes = await routesFor(contextsOf('user', readerCan));
  assert.equal((await get(routes, `/api/clips/${MINE}/file`)).status, 200);
  assert.equal((await get(routes, `/api/clips/${MINE}/file?download=1`)).status, 403);
});

test('an evidence link downloads its own pack only, judged on the pack itself', async () => {
  const { evidenceRoutes } = await import('../src/web/evidence-routes.js');
  const PACK = 'ev_20261221T100500_0a1b2c3d';
  const OTHER_PACK = 'ev_20261221T110500_1a2b3c4d';
  const packCan = (perm, ref) => (perm === 'evidence.download' && ref?.type === 'evidence' && ref.evidenceId === PACK
    && ref.recorderId === SHOP && ref.cameraNo === 1 ? ALLOW : DENIED);
  dir ??= await mkdtemp(path.join(tmpdir(), 'nvr-clip-link-'));
  const file = path.join(dir, 'pack.zip');
  await writeFile(file, Buffer.alloc(8, 2));
  const packs = { status: (id) => ({ id, nvrId: SHOP, cameraNo: 1, state: 'done' }), file: async () => ({ path: file, size: 8, name: 'pack.zip' }) };
  const routes = guardRoutes(evidenceRoutes({ store: { get: async () => null }, packs }), { contexts: contextsOf('guest', packCan) });
  assert.equal((await get(routes, `/api/evidence/${PACK}/file`)).status, 200);
  assert.equal((await get(routes, `/api/evidence/${OTHER_PACK}/file`)).status, 403);
});
