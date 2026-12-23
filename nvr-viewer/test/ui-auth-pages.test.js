import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { installAuthDom, settle, fill } from './helpers/auth-dom.js';
import { GOOD_CODE, TOKENS, createMockAuthServer } from './helpers/mock-auth-server.js';

const ANA = { email: 'ana@example.com', password: 'correct horse battery', displayName: 'Ana' };
let dom;
let mods;
beforeEach(async () => {
  dom = installAuthDom();
  mods = {
    ...(await import('../public/js/api.js')),
    ...(await import('../public/js/auth/auth-api.js')),
    ...(await import('../public/js/auth/auth-pages.js')),
    ...(await import('../public/js/auth/auth-copy.js')),
  };
});
afterEach(() => dom.restore());

/** Opens the sign-in pages at an address, against the mocked §12.1 API. */
async function open(hash, { users, passkeys = false, session = { mode: 'signed-out' }, wrap = (api) => api } = {}) {
  dom.location.hash = hash;
  const server = createMockAuthServer({ users, passkeys });
  const authApi = wrap(mods.createAuthApi(mods.createRequest({ fetchImpl: server.fetch })));
  const signedIn = [];
  const started = [];
  const pages = await mods.startAuthPages({
    authApi, session, passkeys, onSignedIn: (h) => signedIn.push(h), onStartApp: () => started.push(true),
  });
  return { server, pages, signedIn, started, authApi };
}
const go = async (pages, hash) => { dom.location.hash = hash; pages.render(); await settle(); };
const submit = async () => { dom.find('form').dispatch('submit'); await settle(); };
const input = (name) => dom.find(`[name="${name}"]`);
const title = () => dom.find('#auth-title').textContent;

test('the sign-in page: labelled fields with the right autocomplete, no nav, an aria-live message line', async () => {
  await open('#/sign-in');
  assert.equal(document.body.dataset.auth, 'page');
  assert.equal(title(), 'Sign in');
  const email = input('email');
  assert.equal(email.getAttribute('type'), 'email');
  assert.equal(email.getAttribute('autocomplete'), 'username');
  assert.equal(input('password').getAttribute('autocomplete'), 'current-password');
  const label = dom.findAll('label').find((l) => l.getAttribute('for') === email.getAttribute('id'));
  assert.equal(label.textContent, 'Email');
  assert.equal(dom.find('.auth-message').getAttribute('aria-live'), 'polite');
  assert.equal(document.activeElement, email, 'starts in the email field');
  const passkey = dom.findAll('button').find((b) => b.textContent === 'Sign in with a passkey');
  assert.equal(passkey.hidden, true, 'no domain yet: no passkey button');
});

test('the passkey button appears when the server and browser can use passkeys', async () => {
  await open('#/sign-in', { passkeys: true });
  const passkey = dom.findAll('button').find((b) => b.textContent === 'Sign in with a passkey');
  assert.equal(passkey.hidden, false);
});

test('a wrong password says so plainly, clears the password and keeps the email', async () => {
  const { signedIn } = await open('#/sign-in');
  fill(input('email'), ANA.email);
  fill(input('password'), 'wrong wrong wrong');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /don't match/);
  assert.equal(input('password').value, '');
  assert.equal(input('email').value, ANA.email);
  assert.deepEqual(signedIn, []);
});

test('password, then the 2FA code, then back to where the person was going', async () => {
  const { signedIn } = await open(`#/sign-in?return=${encodeURIComponent('#/live?view=front')}`, { users: [{ ...ANA, totp: true }] });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  assert.equal(title(), 'Two-step sign-in');
  const code = input('code');
  assert.equal(code.getAttribute('autocomplete'), 'one-time-code');
  assert.equal(code.getAttribute('inputmode'), 'numeric');
  fill(code, '000000');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /code didn't work/);
  fill(input('code'), GOOD_CODE);
  await submit();
  assert.deepEqual(signedIn, ['#/live?view=front']);
});

test('the 2FA step can switch to a recovery code', async () => {
  const { signedIn } = await open('#/sign-in', { users: [{ ...ANA, totp: true }] });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  dom.findAll('button').find((b) => b.textContent === 'Use a recovery code instead').click();
  assert.equal(input('recovery-code').getAttribute('autocomplete'), 'off');
  fill(input('recovery-code'), 'aaaa-bbbb-cccc');
  await submit();
  assert.deepEqual(signedIn, ['#/home']);
});

test('if the browser drops the session cookie, the page says so instead of looping', async () => {
  const signedOutStill = async () => { throw Object.assign(new Error('Sign in.'), { status: 401, code: 'UNAUTHENTICATED' }); };
  const { signedIn } = await open('#/sign-in', { users: [{ ...ANA, totp: false }], wrap: (api) => ({ ...api, me: signedOutStill }) });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  assert.match(dom.find('.auth-message').textContent, /didn't keep the sign-in/);
  assert.deepEqual(signedIn, []);
});

test('forgot password answers the same for any email, without telling', async () => {
  const { pages } = await open('#/forgot');
  assert.equal(title(), 'Reset your password');
  fill(input('email'), 'nobody@example.com');
  await submit();
  assert.equal(title(), 'Check your email');
  assert.equal(dom.find('#auth-intro').textContent, mods.FORGOT_SENT);
  await go(pages, '#/forgot');
  fill(input('email'), ANA.email);
  await submit();
  assert.equal(dom.find('#auth-intro').textContent, mods.FORGOT_SENT);
});

test('a reset link opens the reset page, drops the token from the address, and sets the password', async () => {
  const { server, pages } = await open(`#/reset?token=${TOKENS.reset}`);
  assert.equal(dom.location.hash, '#/reset', 'the token is not left in the address bar or history');
  assert.equal(title(), 'Choose a new password');
  assert.equal(input('new-password').getAttribute('autocomplete'), 'new-password');
  fill(input('new-password'), 'a brand new password');
  fill(input('confirm-password'), 'a different password');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /aren't the same/);
  fill(input('confirm-password'), 'a brand new password');
  await submit();
  assert.equal(title(), 'Password changed');
  assert.equal(server.state.users[0].password, 'a brand new password');
  assert.ok(pages);
});

test('a used or broken reset link says so in plain words', async () => {
  await open('#/reset?token=expired_token_0123456789');
  fill(input('new-password'), 'a brand new password');
  fill(input('confirm-password'), 'a brand new password');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /expired or was already used/);
});

test('a link pasted by hand (copied by the admin) works', async () => {
  const { pages } = await open('#/reset');
  assert.equal(title(), 'Paste your link');
  fill(input('link'), 'half a link');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /whole link/);
  fill(input('link'), ` https://nvr.example.com/nvr/#/reset?token=${TOKENS.reset} `);
  await submit();
  assert.equal(dom.location.hash, `#/reset?token=${TOKENS.reset}`);
  pages.render();
  assert.equal(title(), 'Choose a new password');
});

test('first-run setup: name and password, then TOTP with a QR drawn here, then recovery codes', async () => {
  const { signedIn, server } = await open(`#/setup?token=${TOKENS.setup}`);
  assert.equal(title(), 'Set up NVR Viewer');
  assert.equal(input('name').getAttribute('autocomplete'), 'name');
  fill(input('name'), 'Boss');
  fill(input('new-password'), 'the first admin password');
  fill(input('confirm-password'), 'the first admin password');
  await submit();
  assert.equal(title(), 'Turn on two-step sign-in');
  assert.ok(dom.find('svg.qr-code') ?? dom.findAll('svg').find((s) => s.getAttribute('class') === 'qr-code'), 'the QR code is drawn locally');
  assert.ok(!server.log.some((l) => !l.path.startsWith('api/')), 'nothing is asked of any other service');
  assert.equal(dom.find('.totp-secret').textContent, 'JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP');
  fill(input('totp-code'), GOOD_CODE);
  await submit();
  assert.match(dom.texts(), /aaaa-bbbb-cccc/);
  const done = dom.findAll('button').find((b) => b.textContent === 'Done');
  assert.equal(done.disabled, true, 'only after saying the codes are saved');
  const saved = dom.findAll('input').find((i) => i.getAttribute('type') === 'checkbox');
  saved.checked = true;
  saved.dispatch('change');
  assert.equal(done.disabled, false);
  done.click();
  await settle();
  assert.deepEqual(signedIn, ['#/home']);
});

// Review item 19: the setup page asks who the link is for (GET /api/setup/:token) and fills in the name.
test('first-run setup: the name the setup command was given is filled in; a spent link says so at once', async () => {
  const { server } = await open(`#/setup?token=${TOKENS.setup}`);
  await settle();
  assert.equal(input('name').value, 'Boss Person');
  assert.match(dom.texts(), /boss@example\.com/);
  assert.ok(server.log.some((l) => l.method === 'GET' && l.path === `api/setup/${TOKENS.setup}`));

  dom.restore();
  dom = installAuthDom();
  await open('#/setup?token=setup_token_spent_000000000');
  await settle();
  assert.equal(title(), 'This setup link has expired');
  assert.equal(dom.findAll('input').length, 0, 'nothing to fill in');
});

test('an org that requires 2FA sends a person without it to the setup step', async () => {
  await open('#/sign-in', { users: [{ ...ANA, requireMfaSetup: true }] });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  assert.equal(title(), 'Turn on two-step sign-in');
  assert.match(dom.find('#auth-intro').textContent, /organisation asks everyone/);
});

test('verify-email: confirms, then goes on', async () => {
  const { started } = await open(`#/verify-email?token=${TOKENS.verify}`, { session: { mode: 'signed-in', me: { user: { id: 'u' } } } });
  await settle();
  assert.equal(title(), 'Email confirmed');
  dom.findAll('button').find((b) => b.textContent === 'Continue').click();
  assert.deepEqual(started, [true]);
});

test('an app address while signed out goes to sign-in, keeping it as the return address', async () => {
  const { pages } = await open('#/sign-in');
  dom.location.hash = '#/recordings';
  pages.render();
  assert.equal(dom.location.hash, `#/sign-in?return=${encodeURIComponent('#/recordings')}`);
});

test('error codes in plain words: SSO_REQUIRED, a wrong recovery code, a refused password on a link page', async () => {
  const ssoOnly = (api) => ({ ...api, signIn: async () => { throw Object.assign(new Error('x'), { code: 'SSO_REQUIRED', status: 403 }); } });
  await open('#/sign-in', { wrap: ssoOnly });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  assert.match(dom.find('.auth-message').textContent, /signs you in with Google or Microsoft/);

  dom.restore();
  dom = installAuthDom();
  await open('#/sign-in', { users: [{ ...ANA, totp: true }] });
  fill(input('email'), ANA.email);
  fill(input('password'), ANA.password);
  await submit();
  dom.findAll('button').find((b) => b.textContent === 'Use a recovery code instead').click();
  fill(input('recovery-code'), 'zzzz-zzzz-zzzz');
  await submit();
  assert.match(dom.find('.auth-message').textContent, /That recovery code didn't work/, 'the server sends INVALID_RECOVERY_CODE for it');

  dom.restore();
  dom = installAuthDom();
  await open(`#/setup?token=${TOKENS.setup}`);
  fill(input('name'), 'Boss');
  fill(input('new-password'), 'password password');
  fill(input('confirm-password'), 'password password');
  await submit();
  // The server's VALIDATION (details.issues at 'password'): its words, under the field, not "this link has expired".
  assert.equal(dom.find('.auth-message').textContent, 'That password is too common. Choose another.', 'not "this link has expired"');
  assert.equal(dom.find('.field-issue')?.textContent, 'That password is too common. Choose another.');
  assert.equal(mods.authErrorMessage({ code: 'TOKEN_INVALID', status: 400, message: 'x' }, 'link'), mods.LINK_PROBLEM);
  assert.equal(mods.authErrorMessage({ status: 404 }, 'link'), mods.LINK_PROBLEM);
  assert.match(mods.authErrorMessage({ code: 'MFA_REQUIRED', status: 409, message: 'x' }), /requires two-step sign-in/,
    'the last second factor of someone required to use one: plain words, not a generic failure');
  assert.equal(mods.envelopeError({ status: 403, headers: new Headers() }, { error: 'x', code: 'ESCALATION' }).message, 'You can\'t give more access than you have.');
});

test('Google and Microsoft sign-in: buttons only for the providers the server lists; the callback lands here', async () => {
  const withSso = (api) => ({ ...api, oidc: async () => ({ providers: ['google', 'microsoft', 'other'] }) });
  const { pages } = await open('#/sign-in', { wrap: withSso });
  const links = dom.findAll('a').filter((a) => /^Sign in with /.test(a.textContent));
  assert.deepEqual(links.map((a) => [a.textContent, a.getAttribute('href')]),
    [['Sign in with Google', 'api/auth/oidc/google/start?intent=sign-in'], ['Sign in with Microsoft', 'api/auth/oidc/microsoft/start?intent=sign-in']]);
  await go(pages, '#/signin?sso=not_linked');
  assert.equal(title(), 'Sign in');
  assert.match(dom.find('.auth-message').textContent, /No account here uses that sign-in yet/);
  assert.equal(dom.location.hash, '#/sign-in', 'said once');
  await go(pages, '#/signin?sso=mfa');
  assert.ok(input('code'), 'the second step, as after a password');
  await go(pages, '#/signin?sso=not_set_up');
  assert.match(dom.find('.auth-message').textContent, /isn't set up here yet\. Use your email and password\./);

  dom.restore();
  dom = installAuthDom();
  await open('#/sign-in');
  assert.equal(dom.findAll('a').some((a) => /^Sign in with /.test(a.textContent)), false, 'none set up: none shown');
});

test('after Google or Microsoft, the second step offers the methods the server named', async () => {
  const { pages } = await open('#/sign-in', { passkeys: true });
  await go(pages, '#/signin?sso=mfa&methods=recovery,passkey');
  assert.ok(input('recovery-code'), 'no authenticator app: a recovery code');
  assert.equal(input('code'), null);
  const buttons = dom.findAll('button').map((b) => b.textContent);
  assert.ok(buttons.includes('Use a passkey instead'));
  assert.equal(buttons.includes('Use the code from your app instead'), false);
  await go(pages, '#/signin?sso=mfa&methods=totp');
  assert.ok(input('code'));
  assert.equal(dom.findAll('button').some((b) => b.textContent === 'Use a recovery code instead'), false, 'no recovery codes: not offered');
  assert.equal(dom.findAll('button').some((b) => b.textContent === 'Use a passkey instead'), false);
});

test('a refused new password is shown under the field, not as a dead link', async () => {
  await open(`#/reset?token=${TOKENS.reset}`);
  fill(input('new-password'), 'password password');
  fill(input('confirm-password'), 'password password');
  await submit();
  const issue = dom.find('.field-issue');
  assert.equal(issue?.textContent, 'That password is too common. Choose another.');
  assert.equal(input('new-password').getAttribute('aria-invalid'), 'true');
  assert.equal(dom.find('.auth-message').textContent, 'That password is too common. Choose another.');
});

test('no signed-out page ever loads itself again: a refused call there is an answer, not a reason to go to sign-in', async (t) => {
  const asked = [];
  const refuse = async (url) => {
    asked.push(String(url));
    return new Response(JSON.stringify({ success: false, data: null, error: 'Sign in to continue.', code: 'UNAUTHENTICATED' }), { status: 401, headers: { 'Content-Type': 'application/json' } });
  };
  t.mock.method(globalThis, 'fetch', refuse); // the app's own calls (api.js), as the server answers them signed out
  for (const hash of ['#/sign-in', '#/sign-in?return=%23%2Flive', '#/forgot', `#/reset?token=${TOKENS.reset}`, `#/setup?token=${TOKENS.setup}`, `#/verify-email?token=${TOKENS.verify}`, '#/invite?token=invite_token_0123456789abc']) {
    const { pages, server } = await open(hash);
    for (let i = 0; i < 5; i += 1) await settle();
    assert.equal(dom.location.reloads, 0, `${hash} stays`);
    assert.ok(server.log.some((c) => String(c.url ?? c.path ?? c).includes('api/status')), 'asked through the sign-in calls');
    pages.stop();
  }
  const { api } = await import('../public/js/api.js');
  await assert.rejects(api.status());
  assert.ok(asked.length > 0, 'the app\'s own call really was refused');
  assert.equal(dom.location.reloads, 0, 'even a call that does go through the app\'s handling');
});

test('inside the app an ended session still goes to sign-in, once, and comes back here after', async () => {
  const { goToSignIn } = await import('../public/js/auth/auth-fetch.js?once');
  dom.location.hash = '#/live';
  goToSignIn();
  goToSignIn();
  assert.equal(dom.location.reloads, 1);
  assert.equal(dom.location.hash, '#/sign-in?return=%23%2Flive');
});
