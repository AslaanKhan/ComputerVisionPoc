// T3.9 and T3.10 (spec §9.4): media WebSocket and talk upgrades are judged like routes: a signed-in principal,
// live.view (+ live.hd for a main stream), a play session of this auth session with playback.view, talk.use on
// the camera; limit.concurrentStreams per org; and a lease that closes the socket (4401 / 4403) when access ends.
// The legacy principal is let through as today.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createMediaAccess, closeFrame, targetOf } from '../src/web/media-access.js';
import { createSessionOwners } from '../src/web/list-filter.js';

const SHOP = 'aaaaaaaa';
const DENIED = Object.freeze({ allow: false, code: 'PERMISSION_DENIED', status: 403 });
const ALLOW = Object.freeze({ allow: true, obligations: { until: null } });
const entitlements = (limit) => new Map([['limit.concurrentStreams', { enabled: true, limit }]]);

/** Contexts of a user who holds `perms` on the shop's camera 1. */
function contextsOf({ perms = [], kind = 'user', sessionId = 's1', limit = null, until = null } = {}) {
  const state = { perms: new Set(perms), kind };
  const contexts = {
    forRequest: async () => Object.freeze({
      principal: Object.freeze({ kind: state.kind, userId: 'u1', sessionId }),
      snap: { org: { id: 'o1' }, entitlements: entitlements(limit) }, requestId: 'r', ip: '127.0.0.1',
      can: (perm, ref) => (state.perms.has(perm) && ref?.recorderId === SHOP && ref?.cameraNo === 1
        ? { allow: true, obligations: { until } } : DENIED),
    }),
  };
  return { contexts, state };
}

const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const url = (path) => new URL(`http://localhost${path}`);
const LIVE_SUB = url(`/media/api/ws?src=nvr_${SHOP}_102`);
const LIVE_MAIN = url(`/media/api/ws?src=nvr_${SHOP}_101`);

/** Every socket a test leased, closed after each test so a failed assertion cannot leave its 30 s recheck running. */
const leased = [];
afterEach(() => leased.splice(0).forEach((s) => s.emit('close')));

function fakeSocket() {
  const s = new EventEmitter();
  leased.push(s);
  // As a net.Socket: end(chunk, cb) writes the chunk, then calls back once it has gone out.
  Object.assign(s, { written: [], ended: false, destroyed: false, writableEnded: false,
    write(b) { this.written.push(Buffer.from(b)); return true; },
    end(chunk, cb) { if (chunk) this.written.push(Buffer.from(chunk)); this.ended = true; this.writableEnded = true; cb?.(); },
    destroy() { if (this.destroyed) return; this.destroyed = true; this.ended = true; this.emit('close'); } });
  return s;
}

test('targets: live main and sub, a play session, talk; anything else is not judged here', () => {
  assert.deepEqual(targetOf(LIVE_MAIN), { kind: 'live', src: `nvr_${SHOP}_101`, recorderId: SHOP, cameraNo: 1, main: true });
  assert.deepEqual(targetOf(LIVE_SUB).main, false);
  assert.deepEqual(targetOf(url(`/media/api/ws?src=nvr_${SHOP}_pb_3_1766400000_abcdef`)),
    { kind: 'playback', src: `nvr_${SHOP}_pb_3_1766400000_abcdef`, recorderId: SHOP, cameraNo: 3 });
  assert.deepEqual(targetOf(url(`/api/nvrs/${SHOP}/talk/1`)), { kind: 'talk', recorderId: SHOP, cameraNo: 1 });
  assert.equal(targetOf(url('/elsewhere')), null);
});

test('live needs live.view, and live.hd for the main stream; nobody signed in is 401', async () => {
  const { contexts, state } = contextsOf({ perms: ['live.view'] });
  const access = createMediaAccess({ contexts, owners: createSessionOwners() });
  assert.equal((await access.judge(req, LIVE_SUB)).ok, true);
  assert.equal((await access.judge(req, LIVE_MAIN)).status, '403 Forbidden');
  state.perms.add('live.hd');
  assert.equal((await access.judge(req, LIVE_MAIN)).ok, true);
  state.kind = 'anonymous';
  assert.equal((await access.judge(req, LIVE_SUB)).status, '401 Unauthorized');
});

test('a play session plays only for the auth session that opened it (or exports.manage)', async () => {
  const owners = createSessionOwners();
  const src = `nvr_${SHOP}_pb_1_1766400000_abcdef`;
  owners.add(src, 'user:s1');
  const mine = createMediaAccess({ contexts: contextsOf({ perms: ['playback.view'] }).contexts, owners });
  assert.equal((await mine.judge(req, url(`/media/api/ws?src=${src}`))).ok, true);
  const other = createMediaAccess({ contexts: contextsOf({ perms: ['playback.view'], sessionId: 's2' }).contexts, owners });
  assert.equal((await other.judge(req, url(`/media/api/ws?src=${src}`))).status, '403 Forbidden');
});

test('talk needs talk.use on the camera', async () => {
  const yes = createMediaAccess({ contexts: contextsOf({ perms: ['talk.use'] }).contexts, owners: createSessionOwners() });
  assert.equal((await yes.judge(req, url(`/api/nvrs/${SHOP}/talk/1`))).ok, true);
  const no = createMediaAccess({ contexts: contextsOf({ perms: ['live.view'] }).contexts, owners: createSessionOwners() });
  assert.equal((await no.judge(req, url(`/api/nvrs/${SHOP}/talk/1`))).status, '403 Forbidden');
});

test('limit.concurrentStreams: the next stream over the limit is 429; a closed one frees its place', async () => {
  const access = createMediaAccess({ contexts: contextsOf({ perms: ['live.view'], limit: 1 }).contexts, owners: createSessionOwners() });
  const first = await access.judge(req, LIVE_SUB);
  const socket = fakeSocket();
  first.lease(socket);
  assert.equal((await access.judge(req, LIVE_SUB)).status, '429 Too Many Requests');
  socket.emit('close');
  assert.equal((await access.judge(req, LIVE_SUB)).ok, true);
});

test('the lease closes the socket with 4403 when the right is taken away, 4401 when signed out', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { contexts, state } = contextsOf({ perms: ['live.view'] });
  const access = createMediaAccess({ contexts, owners: createSessionOwners() });
  const verdict = await access.judge(req, LIVE_SUB);
  const socket = fakeSocket();
  verdict.lease(socket);
  state.perms.delete('live.view');
  t.mock.timers.tick(30_000);
  await new Promise((r) => setImmediate(r));
  assert.equal(socket.ended, true);
  assert.deepEqual(socket.written.at(-1), closeFrame(4403, 'access ended'));

  state.perms.add('live.view');
  const again = await access.judge(req, LIVE_SUB);
  const s2 = fakeSocket();
  again.lease(s2);
  state.kind = 'anonymous';
  t.mock.timers.tick(30_000);
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(s2.written.at(-1), closeFrame(4401, 'signed out'));
});

test('a decision that ends (until) closes the socket then', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'], now: 1_000 });
  const access = createMediaAccess({ contexts: contextsOf({ perms: ['live.view'], until: 6_000 }).contexts, owners: createSessionOwners(), now: () => Date.now() });
  const verdict = await access.judge(req, LIVE_SUB);
  const socket = fakeSocket();
  verdict.lease(socket);
  t.mock.timers.tick(5_000);
  assert.equal(socket.ended, true);
});

test('access that ends in 30 days does not close the video now (a longer wait than a timer can hold)', async () => {
  // Real timers: Node fires one longer than about 24.8 days at once, which mocked timers do not show.
  const access = createMediaAccess({ contexts: contextsOf({ perms: ['live.view'], until: Date.now() + 30 * 86_400_000 }).contexts, owners: createSessionOwners() });
  const verdict = await access.judge(req, LIVE_SUB);
  const socket = fakeSocket();
  verdict.lease(socket);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(socket.ended, false);
});

test('the legacy principal goes through as today, with no lease and no count', async () => {
  const access = createMediaAccess({ contexts: contextsOf({ kind: 'legacy', limit: 0 }).contexts, owners: createSessionOwners() });
  const verdict = await access.judge(req, LIVE_MAIN);
  assert.equal(verdict.ok, true);
  const socket = fakeSocket();
  verdict.lease(socket);
  assert.equal(socket.ended, false);
});

test('talk counts toward limit.concurrentStreams like a video stream', async () => {
  const access = createMediaAccess({ contexts: contextsOf({ perms: ['live.view', 'talk.use'], limit: 1 }).contexts, owners: createSessionOwners() });
  const TALK = url(`/api/nvrs/${SHOP}/talk/1`);
  const talk = await access.judge(req, TALK);
  assert.equal(talk.ok, true);
  const socket = fakeSocket();
  talk.lease(socket);
  assert.equal((await access.judge(req, LIVE_SUB)).status, '429 Too Many Requests', 'a live stream over the limit while talking');
  assert.equal((await access.judge(req, TALK)).status, '429 Too Many Requests', 'a second talk over the limit');
  socket.emit('close');
  assert.equal((await access.judge(req, LIVE_SUB)).ok, true);
});
