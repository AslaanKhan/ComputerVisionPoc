// Review fix (2026-12-22): when access to a media or talk socket ends, the socket is really closed. The app's
// http.Server allows half-open connections, so end() alone left the client's side open: a talk client could
// keep sending audio. The close frame is sent once, then the connection is dropped.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { createMediaAccess, closeFrame } from '../src/web/media-access.js';
import { createSessionOwners } from '../src/web/list-filter.js';

const SHOP = 'aaaaaaaa';
const req = { headers: {}, socket: { remoteAddress: '127.0.0.1' } };
const TALK = new URL(`http://localhost/api/nvrs/${SHOP}/talk/1`);

/** A user whose talk.use on the shop's camera 1 ends at `until`. */
const contextsUntil = (until) => ({
  forRequest: async () => Object.freeze({
    principal: Object.freeze({ kind: 'user', userId: 'u1', sessionId: 's1' }),
    snap: { org: { id: 'o1' }, entitlements: new Map([['limit.concurrentStreams', { enabled: true, limit: null }]]) }, requestId: 'r', ip: '127.0.0.1',
    can: (perm, ref) => (perm === 'talk.use' && ref?.recorderId === SHOP && ref?.cameraNo === 1
      ? { allow: true, obligations: { until } } : { allow: false, code: 'PERMISSION_DENIED', status: 403 }),
  }),
});

/** A connected pair over loopback; the server side allows half-open connections, as http.Server does. */
async function pair() {
  const server = net.createServer({ allowHalfOpen: true });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const client = net.connect({ port: server.address().port, host: '127.0.0.1', allowHalfOpen: true });
  const [serverSide] = await once(server, 'connection');
  await once(client, 'connect');
  return { server, client, serverSide };
}

test('when access ends, the client gets one close frame and the connection is dropped, not left half-open', async () => {
  const { server, client, serverSide } = await pair();
  try {
    const received = [];
    client.on('data', (b) => received.push(b));
    client.on('end', () => {}); // the client never ends its own side: a talk client that keeps sending
    const read = [];
    serverSide.on('data', (b) => read.push(b));

    const access = createMediaAccess({ contexts: contextsUntil(Date.now() + 50), owners: createSessionOwners() });
    const verdict = await access.judge(req, TALK);
    assert.equal(verdict.ok, true);
    verdict.lease(serverSide);

    await Promise.race([once(serverSide, 'close'), new Promise((_, no) => setTimeout(() => no(new Error('the socket was left open')), 3000))]);
    assert.equal(serverSide.destroyed, true);
    assert.deepEqual(Buffer.concat(received), closeFrame(4403, 'access ended'), 'exactly one close frame');
    const before = read.length;
    client.write('more audio');
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(read.length, before, 'nothing more is read from the client');
  } finally {
    client.destroy();
    server.close();
  }
});
