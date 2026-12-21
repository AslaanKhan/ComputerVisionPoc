import { test } from 'node:test';
import assert from 'node:assert/strict';
import { IMKH_HEADER, createSoundRelay } from '../src/isup/sound-relay.js';

const TOKEN = 'secret-token-123';

function fakeFetch(reply) {
  const calls = [];
  const fetchImpl = async (url, opts) => { calls.push({ url, signal: opts?.signal }); return reply(); };
  return { calls, fetchImpl };
}

async function withRelay(fetchImpl, fn) {
  const relay = createSoundRelay({ gatewayUrl: 'http://gw:8081/', token: TOKEN, port: 0, fetchImpl });
  assert.equal(await relay.start(), true);
  try { await fn(`http://127.0.0.1:${relay.port()}`); } finally { await relay.stop(); }
}

test('the relay puts Hikvision\'s IMKH header in front of the gateway stream', async () => {
  const body = Buffer.from([0, 0, 1, 0xba, 1, 2, 3]);
  const { calls, fetchImpl } = fakeFetch(() => new Response(body, { status: 200 }));
  await withRelay(fetchImpl, async (base) => {
    const res = await fetch(`${base}/live/J13218363/2502`);
    assert.equal(res.status, 200);
    const got = Buffer.from(await res.arrayBuffer());
    assert.equal(IMKH_HEADER.length, 40);
    assert.equal(got.subarray(0, 4).toString('latin1'), 'IMKH');
    assert.deepEqual(got.subarray(40), body);
  });
  assert.equal(calls[0].url, `http://gw:8081/live/J13218363/2502?token=${TOKEN}`);
});

test('the relay only serves /live/<device>/<stream>, and passes gateway errors on', async () => {
  const { calls, fetchImpl } = fakeFetch(() => new Response('not connected', { status: 503 }));
  await withRelay(fetchImpl, async (base) => {
    assert.equal((await fetch(`${base}/live/J1/2502`)).status, 503);
    assert.equal((await fetch(`${base}/live/../devices`)).status, 404);
    assert.equal((await fetch(`${base}/live/J1/abc`)).status, 404);
    assert.equal((await fetch(`${base}/isapi/J1/ISAPI/System/deviceInfo`)).status, 404);
    assert.equal((await fetch(`${base}/live/J1/2502`, { method: 'POST' })).status, 404);
  });
  assert.equal(calls.length, 1, 'refused paths never reach the gateway');
});

test('an unreachable gateway gives 502', async () => {
  const { fetchImpl } = fakeFetch(() => { throw new TypeError('fetch failed'); });
  await withRelay(fetchImpl, async (base) => {
    assert.equal((await fetch(`${base}/live/J1/2502`)).status, 502);
  });
});
