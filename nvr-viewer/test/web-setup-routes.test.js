// The first-run setup page's API (spec §11.1, §12.9): GET /api/setup/:token says who the link is for;
// POST /api/setup/:token {password} makes the first Super Admin and signs them in with a setup session
// that may only enrol TOTP. A spent or unknown token answers 400 TOKEN_INVALID.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp } from './helpers/identity-app.js';
import { createBootstrap } from '../src/platform/bootstrap.js';
import { setupRoutes } from '../src/web/setup-routes.js';

const STRONG = 'a long and unusual pass phrase 42';
let w;
let bootstrap;
before(async () => {
  w = await openIdentityApp({
    extraRoutes: ({ t, identity, orgKeys }) => {
      bootstrap = createBootstrap({ sys: t.systemFor('src/platform/bootstrap.js'), publicUrl: 'http://localhost:8787', sessions: identity.sessions, orgKeys });
      return setupRoutes({ bootstrap, sessions: identity.sessions, cookies: identity.cookies });
    },
  });
});
after(() => w.close());

const tokenOf = (link) => new URL(link.replace('/#/', '/')).searchParams.get('token');

test('the link shows who it is for, sets the password once, and signs the founder in to set up TOTP', async () => {
  const { link } = await bootstrap.prepare({ email: 'founder@x.test', name: 'Founder' });
  const token = tokenOf(link);
  const c = w.client();
  const peek = await c.call('GET', `/api/setup/${token}`);
  assert.equal(peek.status, 200, JSON.stringify(peek.body));
  assert.deepEqual(peek.body.data, { email: 'founder@x.test', name: 'Founder' });

  const tooLong = await c.call('POST', `/api/setup/${token}`, { password: STRONG, displayName: 'F'.repeat(101) });
  assert.deepEqual([tooLong.status, tooLong.body.code], [400, 'VALIDATION']);
  const done = await c.call('POST', `/api/setup/${token}`, { password: STRONG, displayName: 'F'.repeat(100) });
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.deepEqual(done.body.data, { next: 'mfa_setup' });
  assert.ok(c.jar.has('nvr_sid'), 'the setup session cookie is set');
  assert.equal(JSON.stringify(done.body).includes(token), false, 'no token in the body');

  const again = await w.client().call('POST', `/api/setup/${token}`, { password: STRONG });
  assert.deepEqual([again.status, again.body.code], [400, 'TOKEN_INVALID']);
  assert.equal((await w.client().call('GET', `/api/setup/${token}`)).status, 404);
});
