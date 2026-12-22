import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { invitationIntro, inviteStep, inviteWords } from '../public/js/auth/invite-page.js';
import { planStart, safeReturnHash, signInHash } from '../public/js/auth/auth-routes.js';

const TOKEN = 'invite_token_0123456789abcdef';
const INVITE = { org: { id: 'o1', name: 'Acme' }, invitedBy: { name: 'Ravi Mehta' }, email: 'sam@acme.test', role: { id: 'r-viewer', name: 'Viewer' }, expiresAt: '2026-12-29T10:00:00Z' };
const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana' };
const SAM = { email: 'sam@acme.test', password: 'correct horse battery', displayName: 'Sam' };

let dom;
let mods;
beforeEach(async () => {
  dom = installAuthDom();
  mods = {
    ...(await import('../public/js/api.js')),
    ...(await import('../public/js/auth/auth-api.js')),
    ...(await import('../public/js/auth/auth-pages.js')),
  };
});
afterEach(() => dom.restore());

async function open({ users = [ANA], signedIn = null, invite = INVITE } = {}) {
  dom.location.hash = `#/invite?token=${TOKEN}`;
  const server = createMockAuthServer({ users, signedIn, invites: { [TOKEN]: { ...invite } } });
  const authApi = mods.createAuthApi(mods.createRequest({ fetchImpl: server.fetch }));
  const session = signedIn ? { mode: 'signed-in', me: await authApi.me() } : { mode: 'signed-out' };
  const done = [];
  await mods.startAuthPages({ authApi, session, passkeys: false, onSignedIn: (h) => done.push(h), onStartApp: () => undefined });
  await settle(8);
  return { server, done };
}
const title = () => dom.find('#auth-title').textContent;
const button = (text) => dom.findAll('button').find((b) => b.textContent === text);

test('which step: join, wrong account, sign in, or create', () => {
  assert.equal(inviteStep(INVITE, { signedIn: true, me: { user: { email: 'SAM@acme.test' } } }), 'join');
  assert.equal(inviteStep(INVITE, { signedIn: true, me: { user: { email: 'ana@example.com' } } }), 'wrong-account');
  assert.equal(inviteStep({ ...INVITE, accountExists: true }, { signedIn: false }), 'sign-in');
  assert.equal(inviteStep({ ...INVITE, accountExists: false }, { signedIn: false }), 'create');
  assert.equal(invitationIntro(INVITE), 'Ravi Mehta invited you to join Acme as Viewer.');
});

test('the invite page opens when signed in, and sign-in may come back to it', () => {
  const route = planStart({ mode: 'signed-in', me: {} }, `#/invite?token=${TOKEN}`);
  assert.equal(route.kind, 'auth');
  assert.equal(safeReturnHash(`#/invite?token=${TOKEN}`), `#/invite?token=${TOKEN}`);
  assert.equal(safeReturnHash('#/reset?token=x'), '#/home');
  assert.match(signInHash(`#/invite?token=${TOKEN}`), /^#\/sign-in\?return=%23%2Finvite/);
});

test('no account yet: create one, then join; the token leaves the address bar', async () => {
  const { server, done } = await open();
  assert.equal(title(), 'Join Acme');
  assert.equal(dom.location.hash, '#/invite');
  assert.match(dom.texts(), /Ravi Mehta invited you to join Acme as Viewer/);
  const email = dom.find('[name="email"]');
  assert.equal(email.value, 'sam@acme.test');
  assert.equal(email.getAttribute('autocomplete'), 'username');
  dom.find('[name="name"]').value = 'Sam Lee';
  dom.find('[name="new-password"]').value = 'a long enough passphrase here';
  dom.find('[name="confirm-password"]').value = 'a long enough passphrase here';
  dom.find('form').dispatch('submit');
  await settle(10);
  assert.deepEqual(server.state.joined, ['o1']);
  assert.deepEqual(done, ['#/home']);
});

test('a password the server refuses: its words under the password field, and nothing joined', async () => {
  const { server, done } = await open();
  dom.find('[name="name"]').value = 'Sam Lee';
  dom.find('[name="new-password"]').value = 'password password';
  dom.find('[name="confirm-password"]').value = 'password password';
  dom.find('form').dispatch('submit');
  await settle(10);
  assert.equal(dom.find('.field-issue')?.textContent, 'That password is too common. Choose another.');
  assert.equal(dom.find('[name="new-password"]').getAttribute('aria-invalid'), 'true');
  assert.deepEqual(server.state.joined, []);
  assert.deepEqual(done, []);
});

test('the org requires 2FA: the TOTP step follows creating the account', async () => {
  const { done } = await open({ invite: { ...INVITE, requireMfa: true } });
  dom.find('[name="name"]').value = 'Sam Lee';
  dom.find('[name="new-password"]').value = 'a long enough passphrase here';
  dom.find('[name="confirm-password"]').value = 'a long enough passphrase here';
  dom.find('form').dispatch('submit');
  await settle(10);
  assert.equal(title(), 'Turn on two-step sign-in');
  assert.deepEqual(done, []);
});

test('an account already exists: sign in first, then come back', async () => {
  await open({ users: [ANA, SAM] });
  button('Sign in to join').click();
  assert.match(dom.location.hash, /^#\/sign-in\?return=%23%2Finvite%3Ftoken%3D/);
});

test('signed in with the invited email: Join', async () => {
  const { server, done } = await open({ users: [ANA, SAM], signedIn: 'sam@acme.test' });
  dom.find('form').dispatch('submit');
  await settle(10);
  assert.deepEqual(server.state.joined, ['o1']);
  assert.deepEqual(done, ['#/home']);
});

test('signed in as someone else: says so and offers Sign out', async () => {
  await open({ users: [ANA, SAM], signedIn: 'ana@example.com' });
  assert.match(dom.texts(), /This invitation is for sam@acme\.test, but you're signed in as ana@example\.com/);
  assert.ok(button('Sign out'));
});

test('a used or expired invitation says so', async () => {
  dom.location.hash = `#/invite?token=${TOKEN}`;
  const server = createMockAuthServer({ users: [ANA] });
  const authApi = mods.createAuthApi(mods.createRequest({ fetchImpl: server.fetch }));
  await mods.startAuthPages({ authApi, session: { mode: 'signed-out' }, passkeys: false, onSignedIn: () => undefined, onStartApp: () => undefined });
  await settle(8);
  assert.equal(title(), 'This invitation can\'t be used');
  assert.match(dom.texts(), /Ask the person who invited you for a new one/);
});

test('a share invitation: "shared access with you", Accept, and no organisation joined', async () => {
  const share = { ...INVITE, kind: 'share' };
  assert.equal(invitationIntro(share), 'Ravi Mehta shared access with you in Acme, as Viewer. You won\'t join Acme: you see only what was shared.');
  assert.deepEqual(inviteWords(share), { title: 'Ravi Mehta shared access with you', verb: 'Accept', action: 'accept', busy: 'Accepting…' });
  assert.equal(inviteWords(INVITE).title, 'Join Acme');
  const { server, done } = await open({ invite: share });
  assert.equal(title(), 'Ravi Mehta shared access with you');
  assert.doesNotMatch(dom.texts(), /join Acme as/);
  assert.ok(button('Create account and accept'));
  dom.find('[name="name"]').value = 'Sam Lee';
  dom.find('[name="new-password"]').value = 'a long enough passphrase here';
  dom.find('[name="confirm-password"]').value = 'a long enough passphrase here';
  dom.find('form').dispatch('submit');
  await settle(10);
  assert.deepEqual(server.state.joined, [], 'accepting a share joins nothing');
  assert.deepEqual(done, ['#/home']);
});

test('a share invitation for someone signed in with that email: Accept', async () => {
  await open({ users: [ANA, SAM], signedIn: SAM.email, invite: { ...INVITE, kind: 'share' } });
  assert.equal(title(), 'Ravi Mehta shared access with you');
  assert.ok(button('Accept'));
});
