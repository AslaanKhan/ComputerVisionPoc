import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installAuthDom, settle, fill } from './helpers/auth-dom.js';
import { GOOD_CODE, createMockAuthServer } from './helpers/mock-auth-server.js';

const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana' };
let dom;
let mods;
beforeEach(async () => {
  dom = installAuthDom();
  mods = {
    ...(await import('../public/js/api.js')),
    ...(await import('../public/js/auth/auth-api.js')),
    ...(await import('../public/js/auth/step-up-dialog.js')),
  };
});
afterEach(() => dom.restore());

function signedIn({ totp = true } = {}) {
  const server = createMockAuthServer({ users: [{ ...ANA, totp }], signedIn: ANA.email });
  const plain = mods.createAuthApi(mods.createRequest({ fetchImpl: server.fetch }));
  const me = { user: { id: 'u', email: ANA.email, mfa: { totp, passkeys: 0 } } };
  const deps = { authApi: plain, me, passkeys: false };
  // The app's request function, with the dialog answering STEP_UP_REQUIRED.
  const request = mods.createRequest({ fetchImpl: server.fetch, onStepUp: (err) => mods.askStepUp(err, deps) });
  return { server, deps, api: mods.createAuthApi(request) };
}
const dialog = () => dom.find('dialog');
const input = (name) => dialog().querySelector(`[name="${name}"]`);
const submit = async () => { dialog().querySelector('form').dispatch('submit'); await settle(); };

test('the dialog asks for the password and code, with the right autocomplete and a live message line', async () => {
  const { deps } = signedIn();
  const answer = mods.askStepUp(null, deps);
  await settle();
  assert.equal(dialog().open, true);
  assert.match(dom.texts(dialog()), /Confirm it's you/);
  assert.equal(input('password').getAttribute('autocomplete'), 'current-password');
  assert.equal(input('code').getAttribute('autocomplete'), 'one-time-code');
  assert.equal(dialog().querySelector('.auth-message').getAttribute('aria-live'), 'polite');
  assert.equal(document.activeElement, input('password'));
  dialog().close('');
  assert.equal(await answer, false);
});

test('no code field for an account without TOTP', async () => {
  const { deps } = signedIn({ totp: false });
  const answer = mods.askStepUp(null, { ...deps, me: { user: { mfa: { totp: false } } } });
  await settle();
  assert.equal(input('code'), null);
  dialog().close('');
  await answer;
});

test('STEP_UP_REQUIRED: ask, confirm, and the change goes through on the retry', async () => {
  const { api, server } = signedIn();
  const removal = api.totpRemove();
  await settle();
  fill(input('password'), 'wrong password here');
  fill(input('code'), GOOD_CODE);
  await submit();
  assert.match(dom.texts(dialog()), /password or code isn't right/);
  assert.equal(dialog().open, true, 'stays open to try again');
  fill(input('password'), ANA.password);
  fill(input('code'), GOOD_CODE);
  await submit();
  assert.deepEqual(await removal, { removed: true });
  assert.equal(dom.find('dialog'), null, 'the dialog is gone');
  assert.equal(server.state.users[0].totp, false);
  assert.equal(server.log.filter((l) => l.method === 'DELETE').length, 2, 'sent once, retried once');
});

test('Cancel gives a plain error and sends nothing more', async () => {
  const { api, server } = signedIn();
  const removal = api.totpRemove().catch((e) => e);
  await settle();
  dialog().querySelectorAll('button').find((b) => b.textContent === 'Cancel').click();
  const err = await removal;
  assert.equal(err.code, 'STEP_UP_REQUIRED');
  assert.match(err.message, /confirm it's you/);
  assert.equal(server.log.filter((l) => l.method === 'DELETE').length, 1);
});

test('several requests needing it at once share one dialog', async () => {
  const { api } = signedIn();
  const a = api.totpRemove();
  const b = api.newRecoveryCodes();
  await settle();
  assert.equal(dom.findAll('dialog').length, 1);
  fill(input('password'), ANA.password);
  fill(input('code'), GOOD_CODE);
  await submit();
  assert.deepEqual(await a, { removed: true });
  assert.deepEqual(await b, { recoveryCodes: ['gggg-hhhh-iiii'] });
});

test('an empty password is caught before asking the server', async () => {
  const { deps, server } = signedIn();
  const answer = mods.askStepUp(null, deps);
  await settle();
  const before = server.log.length;
  await submit();
  assert.match(dom.texts(dialog()), /Type your password/);
  assert.equal(server.log.length, before);
  dialog().close('');
  await answer;
});
