import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAuthFetch, watchPolicy } from '../public/js/auth/auth-fetch.js';
import { createRequest, envelopeError, onSupportReadOnly } from '../public/js/api.js';

const answer = (status, body, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', ...headers },
});

function scripted(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return answers.shift();
  };
  return { calls, fetchImpl };
}

test('a picture (not JSON) comes back untouched', async () => {
  const { fetchImpl } = scripted(new Response('JPEG', { status: 200, headers: { 'Content-Type': 'image/jpeg' } }));
  const res = await createAuthFetch({ fetchImpl })('api/nvrs/a/snapshot/101');
  assert.equal(await res.text(), 'JPEG');
});

test('401 UNAUTHENTICATED calls onUnauthenticated and leaves the body readable', async () => {
  let signIn = 0;
  const { fetchImpl } = scripted(answer(401, { success: false, error: 'Sign in first.', code: 'UNAUTHENTICATED' }));
  const res = await createAuthFetch({ fetchImpl, onUnauthenticated: () => { signIn += 1; } })('api/x');
  assert.equal(signIn, 1);
  assert.equal((await res.json()).code, 'UNAUTHENTICATED');
});

test('a 401 that is not JSON is passed on without going to sign-in', async () => {
  let signIn = 0;
  const { fetchImpl } = scripted(answer(401, 'nope'));
  const res = await createAuthFetch({ fetchImpl, onUnauthenticated: () => { signIn += 1; } })('api/x');
  assert.equal(res.status, 401);
  assert.equal(signIn, 0);
});

test('STEP_UP_REQUIRED asks once, then sends the same request once more', async () => {
  const { fetchImpl, calls } = scripted(
    answer(401, { success: false, code: 'STEP_UP_REQUIRED' }),
    answer(200, { success: true, data: 1 }),
  );
  let asked = 0;
  const f = createAuthFetch({ fetchImpl, onStepUp: async () => { asked += 1; return true; } });
  const res = await f('api/y', { method: 'POST', body: '{"a":1}' });
  assert.equal(res.status, 200);
  assert.equal(asked, 1);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].init.body, '{"a":1}');
});

test('a cancelled step-up returns the 401 without sending again', async () => {
  const { fetchImpl, calls } = scripted(answer(401, { success: false, code: 'STEP_UP_REQUIRED' }));
  const res = await createAuthFetch({ fetchImpl, onStepUp: async () => false })('api/y');
  assert.equal(res.status, 401);
  assert.equal(calls.length, 1);
});

test('a second STEP_UP_REQUIRED after confirming is not retried again', async () => {
  const { fetchImpl, calls } = scripted(
    answer(401, { success: false, code: 'STEP_UP_REQUIRED' }),
    answer(401, { success: false, code: 'STEP_UP_REQUIRED' }),
  );
  const res = await createAuthFetch({ fetchImpl, onStepUp: async () => true })('api/y');
  assert.equal(res.status, 401);
  assert.equal(calls.length, 2);
});

test('every X-Nvr-Policy header reaches the policy watchers', async () => {
  const seen = [];
  const stop = watchPolicy((v) => seen.push(v));
  const { fetchImpl } = scripted(answer(200, { success: true, data: 1 }, { 'X-Nvr-Policy': '7' }), answer(200, { success: true }));
  const f = createAuthFetch({ fetchImpl });
  await f('a');
  await f('b');
  stop();
  assert.deepEqual(seen, ['7']);
});

test('NOT_IN_PLAN and SUPPORT_READ_ONLY get plain words; read-only tells the watchers', () => {
  let readOnly = 0;
  const stop = onSupportReadOnly(() => { readOnly += 1; });
  const plan = envelopeError(new Response(null, { status: 403 }), { success: false, error: 'x', code: 'NOT_IN_PLAN' });
  const ro = envelopeError(new Response(null, { status: 403 }), { success: false, error: 'x', code: 'SUPPORT_READ_ONLY' });
  stop();
  assert.match(plan.message, /^Not in your plan/);
  assert.match(ro.message, /read-only support session/);
  assert.equal(readOnly, 1);
});

test('keepalive is passed through for requests sent while the page closes', async () => {
  const { fetchImpl, calls } = scripted(answer(200, { success: true, data: null }));
  await createRequest({ fetchImpl })('DELETE', 'api/nvrs/a/playback/s', undefined, { keepalive: true });
  assert.equal(calls[0].init.keepalive, true);
});
