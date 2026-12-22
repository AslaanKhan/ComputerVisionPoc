// Review fix (2026-12-22): nobody invites themselves (spec §7.3), whatever their own address looks like.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, roleId } from './helpers/tenancy-fixture.js';
import { openInvitationWorld, FAST_HASHER, PUBLIC_URL } from './helpers/invitation-world.js';
import { createInvitations } from '../src/identity/invitations.js';

let w; let t; let acme; let invites;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'self-invite', { plan: 'business' });
  invites = createInvitations({ db: t.db, sys: t.systemFor('src/identity/invitations.js'), outbox: w.outbox,
    sessions: w.sessions, throttle: w.throttle, hasher: FAST_HASHER, publicUrl: PUBLIC_URL });
});
after(() => t.close());

test('an invitation to your own address is refused', async () => {
  const admin = await actorFor(t, acme.org, acme.admin, { now: Date.now() });
  const viewer = await roleId(t.admin, 'viewer');
  let err;
  try { await invites.create(admin, { email: 'Admin@Self-Invite.test', roleId: viewer }); } catch (e) { err = e; }
  assert.equal(err?.code, 'VALIDATION');
  assert.match(err.message, /yourself/);
});
