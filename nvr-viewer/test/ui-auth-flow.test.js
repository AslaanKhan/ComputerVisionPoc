import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createAuthApi } from '../public/js/auth/auth-api.js';
import { createSignInFlow } from '../public/js/auth/sign-in-flow.js';
import { readSession } from '../public/js/auth/session.js';
import { FORGOT_SENT, authErrorMessage, waitText } from '../public/js/auth/auth-copy.js';
import { newPasswordProblem, passwordStrength } from '../public/js/auth/password-rules.js';
import { GOOD_CODE, RECOVERY_CODES, createMockAuthServer } from './helpers/mock-auth-server.js';

const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana' };
function world(opts) {
  const server = createMockAuthServer(opts);
  const authApi = createAuthApi(createRequest({ fetchImpl: server.fetch }));
  return { server, authApi, flow: createSignInFlow({ authApi, getPasskey: async () => ({ id: 'cred', response: {} }) }) };
}

test('readSession: signed out, signed in, or sign-in off', async () => {
  assert.deepEqual(await readSession(world().authApi), { mode: 'signed-out' });
  const signedIn = await readSession(world({ signedIn: ANA.email }).authApi);
  assert.equal(signedIn.mode, 'signed-in');
  assert.equal(signedIn.me.user.email, ANA.email);
  assert.deepEqual(await readSession({ me: async () => { throw Object.assign(new Error('x'), { status: 404, code: 'NOT_FOUND' }); } }), { mode: 'off' });
  assert.deepEqual(await readSession({ me: async () => { throw Object.assign(new Error('x'), { code: 'OFFLINE' }); } }), { mode: 'off' });
  assert.deepEqual(await readSession({ me: async () => ({ principal: 'legacy' }) }), { mode: 'off' }, 'an answer without a user is not a sign-in');
});

test('password only: straight to done', async () => {
  const { flow, server } = world({ users: [{ ...ANA, totp: false }] });
  assert.deepEqual(await flow.password(` ${ANA.email} `, ANA.password), { step: 'done' });
  assert.equal(server.state.signedIn, ANA.email);
});

test('with TOTP: the code step, then done', async () => {
  const { flow, server } = world({ users: [{ ...ANA, totp: true }] });
  assert.deepEqual(await flow.password(ANA.email, ANA.password), { step: 'mfa', methods: ['totp', 'recovery'] });
  const wrong = await flow.code('000000');
  assert.equal(wrong.step, 'mfa');
  assert.match(wrong.error, /code didn't work/);
  assert.deepEqual(await flow.code(`${GOOD_CODE.slice(0, 3)} ${GOOD_CODE.slice(3)}`), { step: 'done' }, 'spaces are forgiven');
  assert.equal(server.state.signedIn, ANA.email);
});

test('a recovery code works in place of the app code', async () => {
  const { flow } = world({ users: [{ ...ANA, totp: true }] });
  await flow.password(ANA.email, ANA.password);
  assert.deepEqual(await flow.recovery(` ${RECOVERY_CODES[0]} `), { step: 'done' });
});

test('the code is checked for shape before asking the server', async () => {
  const { flow, server } = world({ users: [{ ...ANA, totp: true }] });
  await flow.password(ANA.email, ANA.password);
  const before = server.log.length;
  assert.match((await flow.code('12ab')).error, /6-digit/);
  assert.match((await flow.recovery('  ')).error, /recovery codes/);
  assert.equal(server.log.length, before);
});

test('a dead 2FA step goes back to the password with a plain reason', async () => {
  const { flow, server } = world({ users: [{ ...ANA, totp: true }] });
  await flow.password(ANA.email, ANA.password);
  server.state.pending = null; // expired on the server
  const outcome = await flow.code(GOOD_CODE);
  assert.equal(outcome.step, 'password');
  assert.match(outcome.error, /took too long/);
});

test('wrong password and unknown email say the same thing', async () => {
  const { flow } = world();
  const wrongPassword = await flow.password(ANA.email, 'nope nope nope');
  const unknown = await flow.password('who@example.com', 'nope nope nope');
  assert.equal(wrongPassword.step, 'password');
  assert.equal(wrongPassword.error, unknown.error);
  assert.match(wrongPassword.error, /don't match/);
  assert.match((await flow.password('', '')).error, /Type your email/);
});

test('too many tries says how long to wait', async () => {
  const { flow } = world({ lockedFor: 120 });
  assert.equal((await flow.password(ANA.email, ANA.password)).error, 'Too many tries. Wait 2 minutes, then try again.');
});

test('an org requiring 2FA from someone without it leads to setup', async () => {
  const { flow } = world({ users: [{ ...ANA, requireMfaSetup: true }] });
  assert.deepEqual(await flow.password(ANA.email, ANA.password), { step: 'mfa_setup' });
});

test('a passkey signs in on its own; a cancelled one just goes back', async () => {
  const { authApi, server } = world({ passkeys: true });
  const flow = createSignInFlow({ authApi, getPasskey: async () => ({ id: 'cred', response: {} }) });
  assert.deepEqual(await flow.passkey(), { step: 'done' });
  assert.equal(server.state.signedIn, ANA.email);
  const cancelling = createSignInFlow({ authApi, getPasskey: async () => { throw Object.assign(new Error('x'), { name: 'NotAllowedError' }); } });
  assert.deepEqual(await cancelling.passkey(), { step: 'password' });
  const refusing = createSignInFlow({ authApi, getPasskey: async () => { throw Object.assign(new Error('x'), { name: 'SecurityError' }); } });
  assert.match((await refusing.passkey()).error, /passkey didn't work/);
});

test('a passkey as the second factor', async () => {
  const { flow } = world({ passkeys: true });
  const first = await flow.password(ANA.email, ANA.password);
  assert.deepEqual(first.methods, ['totp', 'recovery', 'passkey']);
  assert.deepEqual(await flow.passkeyAsSecondFactor(), { step: 'done' });
});

test('forgot answers the same for any email, and the page says so without telling', async () => {
  const { authApi } = world();
  assert.deepEqual(await authApi.forgot(ANA.email), { sent: true });
  assert.deepEqual(await authApi.forgot('nobody@example.com'), { sent: true });
  assert.match(FORGOT_SENT, /^If that email has an account, we've sent a link/);
});

test('error words', () => {
  assert.equal(waitText(30), '30 seconds');
  assert.equal(waitText(60), '1 minute');
  assert.equal(waitText(61), '2 minutes');
  assert.match(authErrorMessage({ status: 429 }), /Wait a few minutes/);
  assert.match(authErrorMessage({ status: 400, message: 'x' }, 'link'), /expired or was already used/);
  assert.equal(authErrorMessage({ status: 400, code: 'VALIDATION', message: 'Use at least 12 characters.' }, 'link'),
    'Use at least 12 characters.', 'a weak password on a link page is not a link problem');
  assert.equal(authErrorMessage({ message: 'Server words.' }), 'Server words.');
  assert.equal(authErrorMessage(null), 'Something went wrong. Try again.');
});

test('new password checks and the strength meter', () => {
  assert.match(newPasswordProblem(''), /Type a new password/);
  assert.match(newPasswordProblem('short'), /at least 12/);
  assert.match(newPasswordProblem('x'.repeat(129)), /at most 128/);
  assert.match(newPasswordProblem('ana-likes-cameras', { email: ANA.email }), /email address/);
  assert.match(newPasswordProblem('a long enough password', { confirm: 'something else' }), /aren't the same/);
  assert.equal(newPasswordProblem('a long enough password', { confirm: 'a long enough password', email: ANA.email }), '');
  assert.equal(passwordStrength('short').score, 0);
  assert.equal(passwordStrength('abcdefghijkl').label, 'Weak');
  assert.ok(passwordStrength('Four Words In A Row 2026!').score >= 4);
  assert.ok(passwordStrength('aaaaaaaaaaaaaaaaaaaaaa').score <= 2, 'repeats count less');
});
