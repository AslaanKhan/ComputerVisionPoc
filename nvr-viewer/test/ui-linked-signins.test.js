// Google and Microsoft sign-in on the account page (public/js/account/linked-block.js, spec §10.9): hidden
// until the server names a provider; Link confirms it's you, then leaves for the provider; Unlink asks, then
// removes it (a fresh sign-in, asked by api.js); the provider's answer (#/account?sso=…) is said once.
// Against the auth mock's OIDC routes (shaped as src/web/auth-oidc-routes.js).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement } from './helpers/fake-dom.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { linkAnswerOf, linkedLine } from '../public/js/account/linked-block.js';

const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana Khan' };
const NOW = Date.parse('2026-12-22T10:30:00Z');
const GOOGLE = { provider: 'google', email: 'ana@example.com', linkedAt: '2026-12-19T10:30:00.000Z' };

let dom;
let mods;
beforeEach(async () => {
  dom = installAuthDom({ hash: '#/account' });
  globalThis.Intl.supportedValuesOf ??= () => ['Asia/Kolkata', 'Europe/London'];
  mods = {
    ...(await import('../public/js/api.js')),
    ...(await import('../public/js/auth/auth-api.js')),
    ...(await import('../public/js/account/account-page.js')),
  };
});
afterEach(() => dom.restore());

async function page({ oidc = [], linked = [], hash = '#/account', confirm = async () => true, itsYou = async () => true } = {}) {
  const server = createMockAuthServer({ users: [{ ...ANA }], signedIn: ANA.email, oidc, linked });
  const stepUps = [];
  const request = mods.createRequest({ fetchImpl: server.fetch, onStepUp: async () => { stepUps.push('asked'); server.state.stepUpFresh = true; return true; } });
  const authApi = mods.createAuthApi(request);
  const root = new FakeElement('section');
  document.body.append(root);
  const went = [];
  const cleared = [];
  const deps = { confirm, now: () => NOW, confirmItsYou: itsYou, go: (url) => went.push(url), hash: () => hash, clearAnswer: () => cleared.push(true) };
  const account = mods.createAccountPage(root, { authApi, me: await authApi.me(), passkeys: false, deps });
  await account.enter();
  await settle(8);
  return { server, root, went, cleared, stepUps };
}
const headings = (root) => root.querySelectorAll('h2').map((h) => h.textContent);
const button = (root, label) => root.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === label);

test('the provider\'s answer and a linked line in plain words', () => {
  assert.equal(linkAnswerOf('#/account?sso=linked').ok, true);
  assert.deepEqual(linkAnswerOf('#/account?sso=link_failed&reason=email_mismatch'),
    { ok: false, text: 'That account uses a different email address. Link the one with the same email as this account.' });
  assert.match(linkAnswerOf('#/account?sso=link_failed&reason=taken').text, /already linked to someone else/);
  assert.equal(linkAnswerOf('#/account?sso=link_failed&reason=new_thing').text, 'Linking didn\'t work. Try again.');
  assert.equal(linkAnswerOf('#/account'), null);
  assert.equal(linkAnswerOf('#/account?tab=x'), null);
  assert.equal(linkedLine(null), 'Not linked');
  assert.equal(linkedLine(GOOGLE, NOW), 'Linked as ana@example.com · Linked 3 days ago');
});

test('without a provider set up on the server the block is not there', async () => {
  const { root, server } = await page();
  assert.equal(headings(root).includes('Google and Microsoft sign-in'), false);
  assert.ok(server.log.some((l) => l.path === 'api/auth/oidc'));
  assert.equal(server.log.some((l) => l.path === 'api/me/oidc'), false);
});

test('each provider set up, linked or not', async () => {
  const { root } = await page({ oidc: ['google', 'microsoft'], linked: [GOOGLE] });
  assert.ok(headings(root).includes('Google and Microsoft sign-in'));
  const text = dom.texts(root);
  assert.match(text, /Google \| Linked as ana@example\.com · Linked 3 days ago/);
  assert.match(text, /Microsoft \| Not linked/);
  assert.ok(button(root, 'Unlink Google'));
  assert.ok(button(root, 'Link Microsoft'));
});

test('Link: confirm it\'s you first, then leave for the provider; cancelled, nothing happens', async () => {
  const { root, went } = await page({ oidc: ['microsoft'] });
  button(root, 'Link Microsoft').click();
  await settle(8);
  assert.deepEqual(went, ['api/auth/oidc/microsoft/start?intent=link']);

  const cancelled = await page({ oidc: ['microsoft'], itsYou: async () => false });
  button(cancelled.root, 'Link Microsoft').click();
  await settle(8);
  assert.deepEqual(cancelled.went, []);
});

test('Unlink: asks, confirms it\'s you (fresh sign-in), removes it and says so; No keeps it', async () => {
  const kept = await page({ oidc: ['google'], linked: [GOOGLE], confirm: async () => false });
  button(kept.root, 'Unlink Google').click();
  await settle(8);
  assert.equal(kept.server.state.linked.length, 1);

  const { root, server, stepUps } = await page({ oidc: ['google'], linked: [GOOGLE] });
  button(root, 'Unlink Google').click();
  await settle(12);
  assert.deepEqual(server.state.linked, []);
  assert.deepEqual(stepUps, ['asked']);
  assert.match(dom.texts(root), /Google is unlinked\./);
  assert.match(dom.texts(root), /Google \| Not linked/);
});

test('back from the provider: the answer is said once and the address is tidied', async () => {
  const ok = await page({ oidc: ['google'], linked: [GOOGLE], hash: '#/account?sso=linked' });
  assert.match(dom.texts(ok.root), /Your sign-in is linked/);
  assert.equal(ok.cleared.length, 1);

  const failed = await page({ oidc: ['google'], hash: '#/account?sso=link_failed&reason=email_unverified' });
  assert.match(dom.texts(failed.root), /didn't confirm that account's email address/);
});
