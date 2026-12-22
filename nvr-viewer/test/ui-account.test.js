import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement } from './helpers/fake-dom.js';
import { installAuthDom, settle, fill } from './helpers/auth-dom.js';
import { GOOD_CODE, createMockAuthServer } from './helpers/mock-auth-server.js';
import {
  describeDevice, formatSecret, initialsOf, itemsOf, lastSeenText, recoveryCodesText, sessionRows,
} from '../public/js/account/account-model.js';

const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana Khan' };
const NOW = Date.parse('2026-12-22T10:30:00Z');

test('account words: secret groups, devices, last seen, initials', () => {
  assert.equal(formatSecret('JBSWY3DPEHPK3PXP'), 'JBSW Y3DP EHPK 3PXP');
  assert.equal(formatSecret(''), '');
  assert.equal(describeDevice('Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/131.0 Safari/537.36'), 'Chrome on Windows');
  assert.equal(describeDevice('Mozilla/5.0 (Windows NT 10.0) Chrome/131.0 Edg/131.0'), 'Edge on Windows');
  assert.equal(describeDevice('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Safari/604.1'), 'Safari on iPhone or iPad');
  assert.equal(describeDevice(''), 'Unknown browser');
  assert.equal(lastSeenText(NOW - 30_000, NOW), 'Just now');
  assert.equal(lastSeenText(NOW - 5 * 60_000, NOW), '5 minutes ago');
  assert.equal(lastSeenText(NOW - 60 * 60_000, NOW), '1 hour ago');
  assert.equal(lastSeenText(NOW - 26 * 3_600_000, NOW), 'Yesterday');
  assert.equal(lastSeenText(NOW - 3 * 86_400_000, NOW), '3 days ago');
  assert.equal(lastSeenText('garbage', NOW), '');
  assert.equal(initialsOf({ displayName: 'Ana Khan' }), 'AK');
  assert.equal(initialsOf({ email: 'ana@example.com' }), 'A');
  assert.equal(initialsOf(null), '?');
  assert.deepEqual(itemsOf({ items: [1] }), [1]);
  assert.deepEqual(itemsOf([2]), [2]);
  assert.deepEqual(itemsOf(null), []);
  assert.match(recoveryCodesText(['a', 'b'], 'ana@example.com'), /for ana@example\.com[\s\S]*\na\nb\n/);
});

test('sessions: this device first, then the most recent', () => {
  const rows = sessionRows({ items: [
    { id: 'old', lastSeenAt: '2026-12-01T00:00:00Z', userAgent: 'Firefox/120 (Linux)' },
    { id: 'me', current: true, lastSeenAt: '2026-12-20T00:00:00Z', userAgent: 'Chrome/131 (Windows)', ip: '203.0.113.5' },
    { id: 'new', lastSeenAt: '2026-12-22T10:00:00Z', userAgent: 'Safari/604 (iPhone)' },
  ] }, NOW);
  assert.deepEqual(rows.map((r) => r.id), ['me', 'new', 'old']);
  assert.equal(rows[0].seen, 'This device');
  assert.equal(rows[0].where, '203.0.113.5');
  assert.equal(rows[1].seen, '30 minutes ago');
});

let dom;
let mods;
beforeEach(async () => {
  dom = installAuthDom({ hash: '#/account' });
  globalThis.Intl.supportedValuesOf ??= () => ['Asia/Kolkata', 'Europe/London'];
  mods = {
    ...(await import('../public/js/api.js')),
    ...(await import('../public/js/auth/auth-api.js')),
    ...(await import('../public/js/account/account-page.js')),
    ...(await import('../public/js/account/account-start.js')),
  };
});
afterEach(() => dom.restore());

async function page({ totp = false, passkeys = false, confirm = async () => true } = {}) {
  const server = createMockAuthServer({ users: [{ ...ANA, totp }], signedIn: ANA.email, passkeys });
  // The re-auth dialog is stood in for: it "confirms" by marking the step-up fresh.
  const request = mods.createRequest({ fetchImpl: server.fetch, onStepUp: async () => { server.state.stepUpFresh = true; return true; } });
  const authApi = mods.createAuthApi(request);
  const root = new FakeElement('section');
  document.body.append(root);
  const me = await authApi.me();
  const createPasskey = async (options) => ({ id: `made-for-${options.user.name}`, response: {} });
  const account = mods.createAccountPage(root, { authApi, me, passkeys, deps: { confirm, prompt: async () => 'Laptop', now: () => NOW, createPasskey } });
  await account.enter();
  await settle();
  return { server, root, authApi };
}
const headings = (root) => root.querySelectorAll('h2').map((h) => h.textContent);
const byText = (root, text) => root.querySelectorAll('button').find((b) => b.textContent === text || b.querySelector('span')?.textContent === text);
const named = (root, name) => root.querySelector(`[name="${name}"]`);

test('the account page: profile, password, two-step, sessions, orgs; no passkeys without a domain', async () => {
  const { root } = await page();
  assert.deepEqual(headings(root), ['Profile', 'Password', 'Two-step sign-in', 'Where you\'re signed in', 'Your organisations']);
  assert.equal(named(root, 'name').value, 'Ana Khan');
  assert.equal(named(root, 'name').getAttribute('autocomplete'), 'name');
  assert.equal(named(root, 'current-password').getAttribute('autocomplete'), 'current-password');
  assert.equal(named(root, 'new-password').getAttribute('autocomplete'), 'new-password');
  assert.match(dom.texts(root), /MoreYeahs/);
});

test('passkeys show up once the server says they are available', async () => {
  const { root } = await page({ passkeys: true });
  assert.ok(headings(root).includes('Passkeys'));
  assert.match(dom.texts(root), /No passkeys yet/);
});

test('passkeys: add (named), rename and remove', async () => {
  const { root, server } = await page({ passkeys: true });
  byText(root, 'Add a passkey').click();
  await settle(8);
  assert.deepEqual(server.state.passkeyList.map((p) => p.name), ['Laptop']);
  assert.match(dom.texts(root), /Laptop/);
  assert.match(dom.texts(root), /Passkey added/);
  root.querySelectorAll('button').find((b) => b.getAttribute('aria-label') === 'Remove Laptop').click();
  await settle(8);
  assert.deepEqual(server.state.passkeyList, []);
});

test('saving the profile sends the name', async () => {
  const { root, server } = await page();
  fill(named(root, 'name'), '  Ana K  ');
  root.querySelectorAll('form')[0].dispatch('submit');
  await settle();
  const patch = server.log.find((l) => l.method === 'PATCH');
  assert.equal(patch.body.displayName, 'Ana K');
  assert.equal(server.state.users[0].displayName, 'Ana K');
});

test('changing the password: a wrong current one is said plainly; a right one ends other sessions', async () => {
  const { root, server } = await page();
  const form = root.querySelectorAll('form').find((f) => f.getAttribute('aria-label') === 'Change password');
  fill(named(root, 'current-password'), 'not my password');
  fill(named(root, 'new-password'), 'a better new password');
  fill(named(root, 'confirm-password'), 'a better new password');
  form.dispatch('submit');
  await settle();
  assert.match(dom.texts(form), /current password isn't right/);
  fill(named(root, 'current-password'), ANA.password);
  fill(named(root, 'new-password'), 'a better new password');
  fill(named(root, 'confirm-password'), 'a better new password');
  form.dispatch('submit');
  await settle();
  assert.match(dom.texts(form), /signed out on your other devices/);
  assert.equal(server.state.users[0].password, 'a better new password');
});

test('a new password the server refuses: its words under the new password field (details.issues at "next")', async () => {
  const { root, server } = await page();
  const form = root.querySelectorAll('form').find((f) => f.getAttribute('aria-label') === 'Change password');
  fill(named(root, 'current-password'), ANA.password);
  fill(named(root, 'new-password'), 'password password');
  fill(named(root, 'confirm-password'), 'password password');
  form.dispatch('submit');
  await settle();
  assert.equal(form.querySelector('.field-issue')?.textContent, 'That password is too common. Choose another.');
  assert.equal(named(root, 'new-password').getAttribute('aria-invalid'), 'true');
  assert.equal(server.state.users[0].password, ANA.password, 'not changed');
});

test('a wrong code when setting up two-step: said plainly, still on the page (401 INVALID_CODE is not a sign-out)', async () => {
  const { root, server } = await page({ totp: false });
  byText(root, 'Set up').click();
  await settle();
  fill(named(root, 'totp-code'), '000000');
  root.querySelector('.totp-setup').querySelector('form').dispatch('submit');
  await settle();
  assert.match(dom.texts(root.querySelector('.totp-setup')), /code didn't work/);
  assert.equal(server.state.signedIn, ANA.email);
  assert.equal(server.state.users[0].totp, false);
});

test('two-step setup on the account page: QR drawn locally, code, recovery codes, then On', async () => {
  const { root, server } = await page({ totp: false });
  assert.match(root.querySelector('.account-off').textContent, /Off/);
  byText(root, 'Set up').click();
  await settle();
  assert.ok(root.querySelectorAll('svg').some((s) => s.getAttribute('class') === 'qr-code'));
  assert.ok(server.log.every((l) => l.path.startsWith('api/')), 'no outside service draws the QR code');
  fill(named(root, 'totp-code'), GOOD_CODE);
  root.querySelector('.totp-setup').querySelector('form').dispatch('submit');
  await settle();
  assert.match(dom.texts(root), /aaaa-bbbb-cccc/);
  const saved = root.querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox');
  saved.checked = true;
  saved.dispatch('change');
  byText(root, 'Done').click();
  await settle();
  assert.equal(server.state.users[0].totp, true);
  assert.ok(byText(root, 'Turn off'), 'the block now shows it on');
});

test('turning two-step off asks first, needs the password again, then shows Off', async () => {
  const asked = [];
  const { root, server } = await page({ totp: true, confirm: async (o) => { asked.push(o.title); return true; } });
  byText(root, 'Turn off').click();
  await settle();
  assert.deepEqual(asked, ['Turn off two-step sign-in?']);
  assert.equal(server.state.users[0].totp, false);
  assert.ok(byText(root, 'Set up'));
});

test('new recovery codes are shown once', async () => {
  const { root } = await page({ totp: true });
  byText(root, 'New recovery codes').click();
  await settle();
  assert.match(dom.texts(root), /gggg-hhhh-iiii/);
});

test('sessions: sign one out, or everywhere else', async () => {
  const { root, server } = await page();
  const rows = () => root.querySelectorAll('li').filter((li) => li.classList.contains('account-session'));
  assert.equal(rows().length, 2);
  assert.match(dom.texts(rows()[0]), /Chrome on Windows.*This device/);
  assert.match(dom.texts(rows()[1]), /Safari on iPhone or iPad/);
  rows()[1].querySelector('button').click();
  await settle();
  assert.equal(server.log.filter((l) => l.method === 'DELETE' && l.path === 'api/me/sessions/s2').length, 1);
  assert.equal(rows().length, 1);
  byText(root, 'Sign out everywhere else').click();
  await settle();
  assert.ok(server.log.some((l) => l.path === 'api/me/sessions/revoke-all'));
  assert.match(dom.texts(root), /Signed out everywhere else/);
});

test('the account entry in the rail: initials, a menu, and the account section marker', async () => {
  const navEnd = new FakeElement('ul');
  navEnd.className = 'app-nav-end';
  document.body.append(navEnd);
  const item = mods.accountEntry({ authApi: {}, me: { user: { displayName: 'Ana Khan', email: ANA.email } } });
  const button = item.querySelector('button');
  assert.equal(button.getAttribute('data-nav'), 'account');
  assert.equal(button.getAttribute('aria-haspopup'), 'menu');
  assert.equal(item.querySelector('.account-avatar').textContent, 'AK');
  assert.equal(navEnd.children.includes(item), true);
});
