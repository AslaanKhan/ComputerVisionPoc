import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';

const envelope = (status, body, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
});

/** A fetch that answers from a list, recording each call. */
function scripted(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    const next = answers.shift();
    if (!next) throw new Error('no more answers');
    return typeof next === 'function' ? next() : next;
  };
  return { calls, fetchImpl };
}

test('unwraps the envelope, as before', async () => {
  const { fetchImpl, calls } = scripted(envelope(200, { success: true, data: { ok: 1 } }));
  const request = createRequest({ fetchImpl });
  assert.deepEqual(await request('POST', 'api/x', { a: 1 }), { ok: 1 });
  assert.equal(calls[0].body, '{"a":1}');
});

test('a 204 answer is null instead of an error', async () => {
  const { fetchImpl } = scripted(new Response(null, { status: 204 }));
  assert.equal(await createRequest({ fetchImpl })('POST', 'api/auth/sign-out', {}), null);
});

test('errors carry the status, code and Retry-After seconds', async () => {
  const { fetchImpl } = scripted(envelope(429, { success: false, error: 'Too many tries.', code: 'RATE_LIMITED' }, { 'Retry-After': '120' }));
  const err = await createRequest({ fetchImpl })('POST', 'api/auth/sign-in', {}).catch((e) => e);
  assert.equal(err.message, 'Too many tries.');
  assert.equal(err.code, 'RATE_LIMITED');
  assert.equal(err.status, 429);
  assert.equal(err.retryAfter, 120);
});

test('a server that cannot be reached is OFFLINE', async () => {
  const request = createRequest({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  const err = await request('GET', 'api/status').catch((e) => e);
  assert.equal(err.code, 'OFFLINE');
});

test('401 UNAUTHENTICATED sends the person to sign-in', async () => {
  let sent = 0;
  const { fetchImpl } = scripted(envelope(401, { success: false, error: 'Sign in first.', code: 'UNAUTHENTICATED' }));
  const request = createRequest({ fetchImpl, onUnauthenticated: () => { sent += 1; } });
  const err = await request('GET', 'api/nvrs').catch((e) => e);
  assert.equal(sent, 1);
  assert.equal(err.code, 'UNAUTHENTICATED');
});

test('other 401s (a recorder rejecting its login) never leave the page', async () => {
  let sent = 0;
  const { fetchImpl } = scripted(envelope(401, { success: false, error: 'The recorder refused the login.', code: 'AUTH_FAILED' }));
  const request = createRequest({ fetchImpl, onUnauthenticated: () => { sent += 1; } });
  await assert.rejects(request('POST', 'api/nvrs/test', {}), /refused/);
  assert.equal(sent, 0);
});

test('requests marked handle:false get the error back instead (sign-in pages)', async () => {
  let sent = 0;
  const { fetchImpl } = scripted(envelope(401, { success: false, error: 'Sign in first.', code: 'UNAUTHENTICATED' }));
  const request = createRequest({ fetchImpl, onUnauthenticated: () => { sent += 1; } });
  await assert.rejects(request('GET', 'api/me', undefined, { handle: false }), (e) => e.code === 'UNAUTHENTICATED');
  assert.equal(sent, 0);
});

test('STEP_UP_REQUIRED asks the person again, then retries the request once', async () => {
  const asked = [];
  const { fetchImpl, calls } = scripted(
    envelope(401, { success: false, error: 'Confirm it is you.', code: 'STEP_UP_REQUIRED' }),
    envelope(200, { success: true, data: { removed: true } }),
  );
  const request = createRequest({ fetchImpl, onStepUp: async (err) => { asked.push(err.code); return true; } });
  assert.deepEqual(await request('DELETE', 'api/me/mfa/totp'), { removed: true });
  assert.deepEqual(asked, ['STEP_UP_REQUIRED']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].method, 'DELETE');
});

test('a cancelled re-auth gives the original error, and no retry', async () => {
  const { fetchImpl, calls } = scripted(envelope(401, { success: false, error: 'Confirm it is you.', code: 'STEP_UP_REQUIRED' }));
  const request = createRequest({ fetchImpl, onStepUp: async () => false });
  const err = await request('DELETE', 'api/me/mfa/totp').catch((e) => e);
  assert.equal(err.code, 'STEP_UP_REQUIRED');
  assert.match(err.message, /confirm/i);
  assert.equal(calls.length, 1);
});

test('the retry happens only once, even if the server asks again', async () => {
  let asked = 0;
  const stepUp = () => envelope(401, { success: false, error: 'Confirm it is you.', code: 'STEP_UP_REQUIRED' });
  const { fetchImpl, calls } = scripted(stepUp, stepUp, stepUp);
  const request = createRequest({ fetchImpl, onStepUp: async () => { asked += 1; return true; } });
  await assert.rejects(request('POST', 'api/me/recovery-codes', {}), (e) => e.code === 'STEP_UP_REQUIRED');
  assert.equal(asked, 1);
  assert.equal(calls.length, 2);
});

test('without handlers (sign-in off) the codes are just errors', async () => {
  const { fetchImpl } = scripted(envelope(401, { success: false, error: 'Confirm it is you.', code: 'STEP_UP_REQUIRED' }));
  await assert.rejects(createRequest({ fetchImpl })('GET', 'api/x'), (e) => e.code === 'STEP_UP_REQUIRED');
});
