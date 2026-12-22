// OIDC configuration (spec §10.9, T7.4): off by default; a provider is on only with its client id and
// secret, and only when the public URL is a domain name (no domain yet: off, like passkeys); a
// half-configured provider is a start-up error with a plain message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readOidcConfig, OIDC_PROVIDERS } from '../src/identity/oidc/config.js';

const DOMAIN = 'https://nvr.example.com/nvr';
const TENANT = '11111111-2222-3333-4444-555555555555';

test('nothing set: every provider is off, with the reason', () => {
  const c = readOidcConfig({}, DOMAIN);
  assert.deepEqual(c.enabled, []);
  assert.equal(c.providers.google, undefined);
  assert.equal(c.reason, 'not_configured');
  assert.deepEqual(OIDC_PROVIDERS, ['google', 'microsoft']);
});

test('Google with an id and secret on a domain is on, with its redirect address', () => {
  const c = readOidcConfig({ NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'gid', NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 'gsecret' }, DOMAIN);
  assert.deepEqual(c.enabled, ['google']);
  assert.equal(c.providers.google.issuer, 'https://accounts.google.com');
  assert.equal(c.providers.google.redirectUri, `${DOMAIN}/api/auth/oidc/google/callback`);
  assert.equal(c.providers.google.clientSecret, 'gsecret');
});

test('Microsoft needs a tenant id, and uses that tenant\'s issuer', () => {
  const env = { NVR_APP_OIDC_MICROSOFT_CLIENT_ID: 'mid', NVR_APP_OIDC_MICROSOFT_CLIENT_SECRET: 'ms' };
  assert.throws(() => readOidcConfig(env, DOMAIN), /NVR_APP_OIDC_MICROSOFT_TENANT/);
  assert.throws(() => readOidcConfig({ ...env, NVR_APP_OIDC_MICROSOFT_TENANT: 'common' }, DOMAIN), /tenant id/);
  const c = readOidcConfig({ ...env, NVR_APP_OIDC_MICROSOFT_TENANT: TENANT }, DOMAIN);
  assert.equal(c.providers.microsoft.issuer, `https://login.microsoftonline.com/${TENANT}/v2.0`);
});

test('an id without a secret (or the reverse) is an error that names the missing setting', () => {
  assert.throws(() => readOidcConfig({ NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'gid' }, DOMAIN), /NVR_APP_OIDC_GOOGLE_CLIENT_SECRET/);
  assert.throws(() => readOidcConfig({ NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 's' }, DOMAIN), /NVR_APP_OIDC_GOOGLE_CLIENT_ID/);
});

test('without a domain (an IP address or localhost) OIDC stays off even when configured', () => {
  const env = { NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'gid', NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 's' };
  for (const url of ['https://3.110.0.1/nvr', 'http://localhost:8080', 'https://[2001:db8::1]/nvr', undefined]) {
    const c = readOidcConfig(env, url);
    assert.deepEqual(c.enabled, [], String(url));
    assert.equal(c.reason, 'no_domain');
  }
});

test('the configuration never shows a secret when printed', () => {
  const c = readOidcConfig({ NVR_APP_OIDC_GOOGLE_CLIENT_ID: 'gid', NVR_APP_OIDC_GOOGLE_CLIENT_SECRET: 'very-secret' }, DOMAIN);
  assert.ok(!JSON.stringify(c).includes('very-secret'));
});
