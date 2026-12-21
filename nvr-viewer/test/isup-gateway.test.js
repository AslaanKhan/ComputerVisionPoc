import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RequestError } from '../src/http/request.js';
import { IsapiError } from '../src/isapi/client.js';
import { createIsupGateway } from '../src/isup/gateway.js';

const URL_ = 'http://isup-gateway:8081';
const TOKEN = 'tok_0123456789abcdef';

/** A fake HTTP request function answering by path with { status, body } or throwing. */
const fakeRequest = (answers) => {
  const calls = [];
  const request = async (opts) => {
    calls.push(opts);
    const path = new URL(opts.url).pathname;
    const found = answers[path];
    if (found instanceof Error) throw found;
    if (!found) return { status: 404, headers: {}, rawHeaders: [], body: Buffer.from('{"error":"no route"}') };
    return { status: found.status ?? 200, headers: {}, rawHeaders: [], body: Buffer.from(found.body ?? '') };
  };
  return { request, calls };
};

test('is disabled without a URL or token, and then reports nothing connected', async () => {
  const gw = createIsupGateway({ url: '', token: '' });
  assert.equal(gw.enabled, false);
  assert.equal(await gw.isConnected('J1'), false);
});

test('sends the token and lists connected devices', async () => {
  const { request, calls } = fakeRequest({ '/devices': { body: '[{"deviceId":"J13218363","remoteIp":"1.2.3.4","onlineSince":1}]' } });
  const gw = createIsupGateway({ url: URL_, token: TOKEN, request });
  assert.equal(await gw.isConnected('J13218363'), true);
  assert.equal(await gw.isConnected('OTHER'), false);
  assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls.length, 1, 'device list is cached briefly');
});

test('a gateway that is down or refuses the token says so instead of "not connected"', async () => {
  const down = createIsupGateway({ url: URL_, token: TOKEN, request: fakeRequest({ '/devices': new RequestError('UNREACHABLE', 'refused') }).request });
  await assert.rejects(down.isConnected('J1'), (err) => err.code === 'UNREACHABLE' && /isn't answering/.test(err.message));
  const refused = createIsupGateway({ url: URL_, token: TOKEN, request: fakeRequest({ '/devices': { status: 401 } }).request });
  await assert.rejects(refused.isConnected('J1'), (err) => err.code === 'HTTP_ERROR' && /token/.test(err.message));
});

test('client tunnels ISAPI GET and PUT through the gateway', async () => {
  const { request, calls } = fakeRequest({
    '/isapi/J1/ISAPI/System/deviceInfo': { body: '<DeviceInfo/>' },
    '/isapi/J1/ISAPI/System/time': { body: '<ResponseStatus><statusCode>1</statusCode></ResponseStatus>' },
  });
  const client = createIsupGateway({ url: URL_, token: TOKEN, request }).clientFor('J1');
  const res = await client.get('/ISAPI/System/deviceInfo');
  assert.equal(String(res.body), '<DeviceInfo/>');
  await client.put('/ISAPI/System/time', '<Time/>');
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].body, '<Time/>');
  assert.equal(calls[1].headers['Content-Type'], 'application/xml');
});

test('client maps gateway answers to the usual recorder errors', async () => {
  const cases = [
    [{ status: 503, body: '{"error":"device not connected"}' }, 'UNREACHABLE'],
    [{ status: 502, body: '{"error":"device request failed, error 10"}' }, 'TIMEOUT'],
    [{ status: 504, body: '{"error":"no picture yet"}' }, 'BAD_RESPONSE'],
    [{ status: 404, body: '<ResponseStatus/>' }, 'NOT_FOUND'],
    [{ status: 403, body: '<ResponseStatus/>' }, 'FORBIDDEN'],
    [{ status: 401, body: '{"error":"unauthorized"}' }, 'HTTP_ERROR'],
    [{ status: 429, body: '{"error":"busy"}' }, 'HTTP_ERROR'],
    [new RequestError('UNREACHABLE', 'refused'), 'UNREACHABLE'],
    [new RequestError('TIMEOUT', 'slow'), 'TIMEOUT'],
  ];
  for (const [answer, code] of cases) {
    const { request } = fakeRequest({ '/isapi/J1/ISAPI/System/deviceInfo': answer });
    const client = createIsupGateway({ url: URL_, token: TOKEN, request }).clientFor('J1');
    await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err instanceof IsapiError && err.code === code, `${code}`);
  }
});

test('a gateway refusal is never reported as a wrong recorder password', async () => {
  const { request } = fakeRequest({ '/isapi/J1/ISAPI/System/deviceInfo': { status: 401 } });
  const client = createIsupGateway({ url: URL_, token: TOKEN, request }).clientFor('J1');
  await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err.code !== 'AUTH_FAILED');
});

test('a cancelled request is not sent', async () => {
  const { request, calls } = fakeRequest({});
  const client = createIsupGateway({ url: URL_, token: TOKEN, request }).clientFor('J1');
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(client.get('/ISAPI/System/deviceInfo', { signal: ctl.signal }), (err) => err.code === 'CANCELLED');
  assert.equal(calls.length, 0);
});

test('device ids are encoded into the path', async () => {
  const { request, calls } = fakeRequest({});
  const client = createIsupGateway({ url: URL_, token: TOKEN, request }).clientFor('a/b');
  await client.get('/ISAPI/System/deviceInfo').catch(() => {});
  assert.match(calls[0].url, /\/isapi\/a%2Fb\/ISAPI\//);
});

test('live source hands go2rtc the camera\'s own H.265 (remuxed, not transcoded)', () => {
  const gw = createIsupGateway({ url: URL_, token: TOKEN });
  const src = gw.liveSource('J1', '101');
  assert.equal(src, `ffmpeg:${URL_}/live/J1/101?token=${TOKEN}#input=isup#video=copy`);
});

test('a camera with sound is read through the sound relay and gets AAC; the token stays out of it', () => {
  const gw = createIsupGateway({ url: URL_, token: TOKEN, soundRelayUrl: 'http://127.0.0.1:8788' });
  assert.equal(gw.soundReady, true);
  const src = gw.liveSource('J1', '2501', { audio: true });
  assert.equal(src, 'ffmpeg:http://127.0.0.1:8788/live/J1/2501#input=isup#video=copy#audio=aac');
  assert.ok(!src.includes(TOKEN));
  assert.equal(gw.liveSource('J1', '101'), `ffmpeg:${URL_}/live/J1/101?token=${TOKEN}#input=isup#video=copy`, 'no sound: unchanged');
});

test('without the sound relay no sound is asked for (asking for it would stop the video)', () => {
  const gw = createIsupGateway({ url: URL_, token: TOKEN });
  assert.equal(gw.soundReady, false);
  assert.equal(gw.liveSource('J1', '2501', { audio: true }), `ffmpeg:${URL_}/live/J1/2501?token=${TOKEN}#input=isup#video=copy`);
});

test('the gateway token never reaches the log', async () => {
  const { redactUrls } = await import('../src/media/go2rtc.js');
  const line = `source failed: ffmpeg:${URL_}/live/J1/101?token=${TOKEN}#video=h264 and src=ffmpeg%3Ahttp%3A%2F%2Fgw%2Flive%3Ftoken%3D${TOKEN}`;
  assert.ok(!redactUrls(line).includes(TOKEN));
});
