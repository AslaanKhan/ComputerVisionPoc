import { test, after, before } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createIsapiClient, IsapiError } from '../src/isapi/client.js';
import { RequestError } from '../src/http/request.js';
import { closedPort, startMockNvr } from './helpers/mock-nvr.js';

let nvr;
before(async () => { nvr = await startMockNvr(); });
after(() => nvr.close());

const clientWith = (overrides = {}) => createIsapiClient({
  host: '127.0.0.1', httpPort: nvr.port, useHttps: false, username: 'admin', password: 'S3cret!pass', ...overrides,
});

test('logs in with digest auth and reuses the challenge for later requests', async () => {
  const client = clientWith();
  const before = nvr.stats.requests;
  const res = await client.get('/ISAPI/System/deviceInfo');
  assert.equal(res.status, 200);
  assert.match(res.body.toString(), /PT-NR3A32-M8/);
  await client.get('/ISAPI/System/deviceInfo');
  assert.equal(nvr.stats.requests - before, 3, 'one challenge round trip, then direct requests');
});

test('parallel calls are queued so none fail the nonce check', async () => {
  const client = clientWith();
  const failedBefore = nvr.stats.failedLogins;
  const results = await Promise.all(Array.from({ length: 5 }, () => client.get('/ISAPI/System/deviceInfo')));
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(nvr.stats.failedLogins - failedBefore, 0, 'no digest attempt is ever rejected');
});

test('wrong password gives AUTH_FAILED', async () => {
  await assert.rejects(clientWith({ password: 'nope' }).get('/ISAPI/System/deviceInfo'),
    (err) => err instanceof IsapiError && err.code === 'AUTH_FAILED');
});

test('unknown endpoint gives NOT_FOUND', async () => {
  await assert.rejects(clientWith().get('/ISAPI/Nope'), (err) => err.code === 'NOT_FOUND');
});

test('closed port gives UNREACHABLE', async () => {
  const port = await closedPort();
  await assert.rejects(clientWith({ httpPort: port }).get('/ISAPI/System/deviceInfo'), (err) => err.code === 'UNREACHABLE');
});

test('silent server gives TIMEOUT', async () => {
  const silent = http.createServer(() => {});
  await new Promise((r) => silent.listen(0, '127.0.0.1', r));
  try {
    const client = clientWith({ httpPort: silent.address().port, timeoutMs: 200 });
    await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err.code === 'TIMEOUT');
  } finally {
    silent.closeAllConnections();
    await new Promise((r) => silent.close(r));
  }
});

test('server offering only Basic auth is reported as unsupported login', async () => {
  const basicOnly = http.createServer((req, res) => {
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="x"' });
    res.end();
  });
  await new Promise((r) => basicOnly.listen(0, '127.0.0.1', r));
  try {
    await assert.rejects(clientWith({ httpPort: basicOnly.address().port }).get('/ISAPI/System/deviceInfo'),
      (err) => err.code === 'AUTH_FAILED' && /doesn't support/.test(err.message));
  } finally {
    await new Promise((r) => basicOnly.close(r));
  }
});

test('other HTTP errors map to HTTP_ERROR and 403 to FORBIDDEN', async () => {
  const statuses = [500, 403];
  const server = http.createServer((req, res) => { res.writeHead(statuses.shift()); res.end(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const client = clientWith({ httpPort: server.address().port });
    await assert.rejects(client.get('/a'), (err) => err.code === 'HTTP_ERROR' && err.status === 500);
    await assert.rejects(client.get('/b'), (err) => err.code === 'FORBIDDEN');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('a rejected login is not retried during the cooldown, so the NVR user is not locked', async () => {
  let clock = 1_000;
  const client = clientWith({ password: 'nope', now: () => clock });
  const before = { ...nvr.stats };
  await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err.code === 'AUTH_FAILED');
  assert.equal(nvr.stats.failedLogins - before.failedLogins, 1, 'one bad digest attempt');

  await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err.code === 'AUTH_FAILED');
  assert.equal(nvr.stats.requests - before.requests, 2, 'blocked call never reaches the NVR');

  clock += 61_000;
  await assert.rejects(client.get('/ISAPI/System/deviceInfo'), (err) => err.code === 'AUTH_FAILED');
  assert.equal(nvr.stats.failedLogins - before.failedLogins, 2, 'cached challenge: one attempt, no second retry');
  assert.equal(nvr.stats.requests - before.requests, 3);
});

test('a recorder back from a restart is not signed in to for a minute; a short gap changes nothing', async () => {
  let clock = 0;
  let isUp = true;
  const sent = []; // whether each request carried a login
  const request = async ({ headers }) => {
    if (!isUp) throw new RequestError('CONNECTION', 'refused');
    sent.push(Boolean(headers.Authorization));
    return headers.Authorization ? { status: 200, headers: {}, rawHeaders: [], body: Buffer.from('') } : { status: 401, headers: {}, rawHeaders: ['WWW-Authenticate', 'Digest realm="r", nonce="n", qop="auth"'], body: Buffer.from('') };
  };
  const client = clientWith({ request, now: () => clock });
  const fails = async () => { await assert.rejects(client.get('/x'), { code: 'UNREACHABLE' }); clock += 10_000; };
  await client.get('/x');
  isUp = false;
  await fails();
  isUp = true;
  await client.get('/x');
  assert.equal(client.isStarting(), false, 'a short gap');

  isUp = false;
  for (let i = 0; i < 6; i += 1) await fails();
  assert.equal(client.isStarting(), true);
  isUp = true;
  sent.length = 0;
  await assert.rejects(client.get('/x'), /has just started/);
  clock += 59_000;
  await assert.rejects(client.get('/x'), /has just started/);
  assert.deepEqual([sent, client.isStarting()], [[false], true], 'asked once, without the login');
  clock += 2_000;
  await client.get('/x');
  assert.deepEqual([sent.at(-1), client.isStarting()], [true, false]);
});

test('an unreachable NVR is not hammered during the cooldown', async () => {
  let calls = 0;
  const request = async () => { calls += 1; throw new RequestError('UNREACHABLE', 'down'); };
  let clock = 0;
  const client = clientWith({ request, now: () => clock });
  await assert.rejects(client.get('/a'), (err) => err.code === 'UNREACHABLE');
  await assert.rejects(client.get('/a'), (err) => err.code === 'UNREACHABLE');
  assert.equal(calls, 1);
  clock = 6_000;
  await assert.rejects(client.get('/a'), (err) => err.code === 'UNREACHABLE');
  assert.equal(calls, 2);
});

test('a cancelled request never reaches the NVR', async () => {
  const before = nvr.stats.requests;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(clientWith().get('/ISAPI/System/deviceInfo', { signal: controller.signal }),
    (err) => err.code === 'CANCELLED');
  assert.equal(nvr.stats.requests, before);
});
