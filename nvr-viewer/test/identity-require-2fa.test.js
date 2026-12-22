// Security review (finding 2): an org's "require 2FA" is enforced on every request, not only at sign-in.
//   - A member whose session has no second factor is treated as a setup session in that org: they may only
//     set up TOTP (which then makes the session a full one).
//   - Someone acting there through a share ("Shared with me", X-Nvr-Org) is refused with 403
//     MFA_SETUP_REQUIRED until their session has a second factor.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp } from './helpers/identity-app.js';
import { seedOrg, seedMembership, ownerRole } from './helpers/db-seed.js';
import { totpCodeAt } from '../src/identity/totp.js';

const T0 = Date.parse('2026-12-22T10:00:00Z');
let clock = T0;
let w;
let strict;
let other;
before(async () => {
  w = await openIdentityApp({ now: () => clock });
  strict = await seedOrg(w.t.admin, { slug: 'strict', plan: 'business' });
  other = await seedOrg(w.t.admin, { slug: 'other', plan: 'business' });
});
after(() => w.close());

const require2fa = (org, on) => w.t.admin.query(`update app.orgs set security = $2::jsonb where id = $1`,
  [org, JSON.stringify({ require2fa: on })]);

test('a member signed in before the org turned 2FA on may only set it up; then the session is a full one', async () => {
  clock = T0;
  const id = await w.addUser('meg@example.com');
  await seedMembership(w.t.admin, strict, id, await ownerRole(w.t.admin));
  await require2fa(strict, false);
  const c = await w.signIn('meg@example.com');
  assert.equal((await c.call('GET', '/api/probe/read')).status, 200);

  await require2fa(strict, true);
  const me = await c.call('GET', '/api/me');
  assert.deepEqual([me.status, me.body.code], [401, 'UNAUTHENTICATED'], 'the UI goes to sign-in, which offers the setup');
  assert.equal((await c.call('GET', '/api/probe/read')).status, 401);
  const start = await c.call('POST', '/api/me/mfa/totp', {});
  assert.equal(start.status, 200, 'the setup routes take the session, with no step-up');
  const confirm = await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(start.body.data.secret, clock) });
  assert.equal(confirm.status, 200);
  assert.equal((await c.call('GET', '/api/me')).status, 200);
  assert.equal((await c.call('GET', '/api/probe/read')).status, 200);
  await require2fa(strict, false);
});

test('someone the org shares with is refused there until their session has a second factor', async () => {
  clock = T0;
  const id = await w.addUser('sid@example.com');
  await seedMembership(w.t.admin, other, id, await ownerRole(w.t.admin));
  await w.t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, role_id, created_by, resource_type)
    values ($1, 'user', $2, $3, $2, 'org')`, [strict, id, await ownerRole(w.t.admin)]);
  await require2fa(strict, false);
  const c = await w.signIn('sid@example.com');
  const header = { 'X-Nvr-Org': strict };
  assert.equal((await c.call('GET', '/api/probe/read', undefined, header)).status, 200, 'the share works');

  await require2fa(strict, true);
  const there = await c.call('GET', '/api/probe/read', undefined, header);
  assert.deepEqual([there.status, there.body.code], [403, 'MFA_SETUP_REQUIRED']);
  assert.match(there.body.error, /two-step sign-in/);
  const swap = await c.call('PUT', '/api/me/active-org', { orgId: strict });
  assert.deepEqual([swap.status, swap.body.code], [403, 'MFA_SETUP_REQUIRED'], '"Shared with me" refuses the switch');
  assert.equal((await c.call('GET', '/api/probe/read')).status, 200, 'their own org still works');
  assert.equal((await c.call('GET', '/api/me')).status, 200);

  // Already switched before the org turned 2FA on: the org's data is refused, the account still works.
  await w.t.admin.query('update app.sessions set active_org_id = $2 where user_id = $1', [id, strict]);
  assert.equal((await c.call('GET', '/api/probe/read')).body.code, 'MFA_SETUP_REQUIRED');
  assert.equal((await c.call('GET', '/api/me')).status, 200);
  assert.equal((await c.call('PUT', '/api/me/active-org', { orgId: other })).status, 200, 'they can switch back');

  // With TOTP on (the confirm makes this session pwd + otp), the share works again.
  clock = T0 + 60e3;
  const start = await c.call('POST', '/api/me/mfa/totp', {});
  assert.equal(start.status, 200);
  assert.equal((await c.call('POST', '/api/me/mfa/totp/confirm', { code: totpCodeAt(start.body.data.secret, clock) })).status, 200);
  assert.equal((await c.call('GET', '/api/probe/read', undefined, header)).status, 200);
  assert.equal((await c.call('PUT', '/api/me/active-org', { orgId: strict })).status, 200);
  await require2fa(strict, false);
});

test('joining a 2FA org while signed in (an invitation accepted): that org is the setup session until TOTP is on', async () => {
  clock = T0;
  const id = await w.addUser('ivo@example.com');
  await seedMembership(w.t.admin, other, id, await ownerRole(w.t.admin));
  await require2fa(strict, true);
  const c = await w.signIn('ivo@example.com');
  // What accepting does (invitations.js): the membership, then the session's active org (setActiveOrg).
  await seedMembership(w.t.admin, strict, id, await ownerRole(w.t.admin));
  assert.equal((await c.call('PUT', '/api/me/active-org', { orgId: strict })).status, 200, 'a member may switch');
  assert.equal((await c.call('GET', '/api/probe/read')).status, 401, 'only the TOTP setup now');
  assert.equal((await c.call('POST', '/api/me/mfa/totp', {})).status, 200, 'which needs no step-up');
  assert.equal((await c.call('GET', '/api/probe/read', undefined, { 'X-Nvr-Org': other })).status, 200, 'their other org still works');
  await require2fa(strict, false);
});

test('the page words MFA_SETUP_REQUIRED plainly and says where to turn it on', async () => {
  const { envelopeError } = await import('../public/js/api.js');
  const err = envelopeError(new Response(null, { status: 403 }), { success: false, error: 'x', code: 'MFA_SETUP_REQUIRED' });
  assert.equal(err.code, 'MFA_SETUP_REQUIRED');
  assert.match(err.message, /two-step sign-in/);
  assert.match(err.message, /Your account/);
});
