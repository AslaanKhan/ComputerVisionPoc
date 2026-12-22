import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AUTH_PAGES, parseAuthRoute, planStart, safeReturnHash, signInHash, tokenFromPaste,
} from '../public/js/auth/auth-routes.js';

const TOKEN = 'Abc_def-0123456789xyzXYZ';

test('the auth pages have their own addresses', () => {
  assert.deepEqual([...AUTH_PAGES], ['sign-in', 'forgot', 'reset', 'setup', 'verify-email', 'invite']);
  assert.deepEqual(parseAuthRoute('#/sign-in'), { page: 'sign-in', token: '', returnHash: '#/home' });
  assert.deepEqual(parseAuthRoute('#/forgot'), { page: 'forgot', token: '', returnHash: '#/home' });
  assert.deepEqual(parseAuthRoute(`#/reset?token=${TOKEN}`), { page: 'reset', token: TOKEN, returnHash: '#/home' });
  assert.deepEqual(parseAuthRoute(`#/SETUP/?token=${TOKEN}`), { page: 'setup', token: TOKEN, returnHash: '#/home' });
  assert.equal(parseAuthRoute(`#/verify-email?token=${TOKEN}`).token, TOKEN);
});

test('the OIDC callback\'s sso= and methods= are read; unknown ones are dropped', () => {
  assert.deepEqual(parseAuthRoute('#/sign-in?sso=mfa&methods=recovery,passkey,bogus,recovery'),
    { page: 'sign-in', token: '', returnHash: '#/home', sso: 'mfa', methods: ['recovery', 'passkey'] });
  assert.deepEqual(parseAuthRoute('#/sign-in?sso=mfa'), { page: 'sign-in', token: '', returnHash: '#/home', sso: 'mfa' });
  assert.deepEqual(parseAuthRoute('#/sign-in?sso=not_set_up&methods=totp'), { page: 'sign-in', token: '', returnHash: '#/home', sso: 'not_set_up' });
  assert.deepEqual(parseAuthRoute('#/sign-in?sso=other'), { page: 'sign-in', token: '', returnHash: '#/home' });
});

test('app sections and unknown addresses are not auth pages', () => {
  assert.equal(parseAuthRoute('#/live'), null);
  assert.equal(parseAuthRoute(''), null);
  assert.equal(parseAuthRoute('#/account'), null);
  assert.equal(parseAuthRoute(undefined), null);
});

test('sign-in keeps where the person was going, and only safe in-app places', () => {
  assert.equal(parseAuthRoute(`#/sign-in?return=${encodeURIComponent('#/live?view=abc')}`).returnHash, '#/live?view=abc');
  assert.equal(safeReturnHash('#/recordings'), '#/recordings');
  assert.equal(safeReturnHash('https://evil.example/'), '#/home');
  assert.equal(safeReturnHash('javascript:alert(1)'), '#/home');
  assert.equal(safeReturnHash('#//evil.example'), '#/home');
  assert.equal(safeReturnHash('#/sign-in'), '#/home', 'never back to a sign-in page');
  assert.equal(safeReturnHash('#/reset?token=x'), '#/home');
  assert.equal(safeReturnHash(`#/live?${'a'.repeat(600)}`), '#/home', 'too long');
  assert.equal(safeReturnHash(''), '#/home');
});

test('signInHash carries a return address unless it is Home', () => {
  assert.equal(signInHash('#/live'), `#/sign-in?return=${encodeURIComponent('#/live')}`);
  assert.equal(signInHash('#/home'), '#/sign-in');
  assert.equal(signInHash(''), '#/sign-in');
  assert.equal(signInHash('#/forgot'), '#/sign-in');
});

test('tokenFromPaste reads a whole pasted link or the bare token', () => {
  assert.equal(tokenFromPaste(`https://nvr.example.com/nvr/#/reset?token=${TOKEN}`), TOKEN);
  assert.equal(tokenFromPaste(`  ${TOKEN}  `), TOKEN);
  assert.equal(tokenFromPaste(`#/setup?token=${TOKEN}.`), TOKEN, 'a full stop copied from a sentence is dropped');
  assert.equal(tokenFromPaste('not a token'), '');
  assert.equal(tokenFromPaste(''), '');
  assert.equal(tokenFromPaste('short'), '');
});

test('planStart: with sign-in off the app starts whatever the address says', () => {
  for (const hash of ['', '#/live', '#/sign-in', `#/reset?token=${TOKEN}`, '#/account']) {
    assert.deepEqual(planStart({ mode: 'off' }, hash), { kind: 'app' });
  }
});

test('planStart: signed out goes to sign-in with the return address, or the auth page asked for', () => {
  assert.deepEqual(planStart({ mode: 'signed-out' }, '#/live'), {
    kind: 'auth', route: { page: 'sign-in', token: '', returnHash: '#/live' },
  });
  assert.deepEqual(planStart({ mode: 'signed-out' }, `#/reset?token=${TOKEN}`), {
    kind: 'auth', route: { page: 'reset', token: TOKEN, returnHash: '#/home' },
  });
});

test('planStart: signed in skips sign-in and forgot, but still opens a link it was sent', () => {
  const signedIn = { mode: 'signed-in', me: { user: { id: 'u1' } } };
  assert.deepEqual(planStart(signedIn, '#/live'), { kind: 'app' });
  assert.deepEqual(planStart(signedIn, `#/sign-in?return=${encodeURIComponent('#/recordings')}`), { kind: 'app', hash: '#/recordings' });
  assert.deepEqual(planStart(signedIn, '#/forgot'), { kind: 'app', hash: '#/home' });
  assert.equal(planStart(signedIn, `#/verify-email?token=${TOKEN}`).kind, 'auth');
  assert.equal(planStart(signedIn, `#/reset?token=${TOKEN}`).kind, 'auth');
});
