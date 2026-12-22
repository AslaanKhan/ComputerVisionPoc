// Review fix (2026-12-22): a member's API keys go with them. A key's scopes were checked against its
// creator's rights (§7.3), so when the creator is removed from the org their keys here are revoked (and
// audited, in the same transaction); while the creator's membership is suspended their keys give nothing,
// and work again when it is reactivated. Keys made by someone with no membership here (platform staff in a
// support session, an integrator's people) are not affected by this rule.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { makeOrg, actorFor, addMember } from './helpers/tenancy-fixture.js';
import { seedUser } from './helpers/db-seed.js';
import { openInvitationWorld } from './helpers/invitation-world.js';
import { createApiKeys } from '../src/identity/api-keys.js';
import { createMembersService } from '../src/tenancy/members.js';

let w; let t; let acme; let keys; let members; let audits;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-mk', { plan: 'business' });
  audits = [];
  const audit = { write: async (e) => { audits.push(e); } };
  keys = createApiKeys({ db: t.db, sys: t.systemFor('src/identity/api-keys.js'), throttle: w.throttle, audit });
  members = createMembersService({ db: t.db, audit });
});
after(() => t.close());

const actor = (userId) => actorFor(t, acme.org, userId, { now: Date.now() });
const revokedAt = async (id) => (await t.admin.query('select revoked_at from app.api_keys where id = $1', [id])).rows[0].revoked_at;

test('removing a member revokes their API keys here; other people\'s keys stay', async () => {
  const ann = await addMember(t.admin, acme.org, 'ann-mk@acme-mk.test', 'admin');
  const annKey = await keys.create(await actor(ann), { name: 'Ann wall', scopes: ['live.view'] });
  const ownerKey = await keys.create(await actor(acme.owner), { name: 'Owner wall', scopes: ['live.view'] });
  assert.ok(await keys.principalFor(annKey.key));

  await members.remove(await actor(acme.owner), ann);
  assert.notEqual(await revokedAt(annKey.id), null, 'revoked, so lists show it as no longer active');
  assert.equal(await keys.principalFor(annKey.key), null);
  assert.ok(await keys.principalFor(ownerKey.key), 'the owner\'s key still works');
  const removal = audits.findLast((e) => e.action === 'member.remove');
  assert.deepEqual(removal?.details?.apiKeysRevoked, 1, JSON.stringify(removal?.details));
});

test('leaving revokes the leaver\'s keys too', async () => {
  const bo = await addMember(t.admin, acme.org, 'bo-mk@acme-mk.test', 'admin');
  const boKey = await keys.create(await actor(bo), { name: 'Bo wall', scopes: ['live.view'] });
  await members.remove(await actor(bo), bo);
  assert.equal(await keys.principalFor(boKey.key), null);
  assert.notEqual(await revokedAt(boKey.id), null);
});

test('a suspended member\'s keys give nothing while suspended, and work again once reactivated', async () => {
  const cy = await addMember(t.admin, acme.org, 'cy-mk@acme-mk.test', 'admin');
  const cyKey = await keys.create(await actor(cy), { name: 'Cy wall', scopes: ['live.view'] });
  await members.patch(await actor(acme.owner), cy, { status: 'suspended' });
  assert.equal(await keys.principalFor(cyKey.key), null);
  assert.equal(await revokedAt(cyKey.id), null, 'not revoked: suspension can be undone');
  const listed = async () => (await keys.list(await actor(acme.owner))).find((k) => k.id === cyKey.id);
  assert.deepEqual([(await listed()).active, (await listed()).paused], [true, true], 'the list says why it gives nothing');
  await members.patch(await actor(acme.owner), cy, { status: 'active' });
  assert.ok(await keys.principalFor(cyKey.key));
  assert.equal((await listed()).paused, false);
});

test('a key made by someone with no membership here (staff, an integrator) keeps working', async () => {
  const staff = await seedUser(t.admin, 'staff-mk@platform.test');
  const made = await keys.create(await actor(acme.owner), { name: 'Staff made', scopes: ['live.view'] });
  await t.admin.query('update app.api_keys set created_by = $2 where id = $1', [made.id, staff]);
  assert.ok(await keys.principalFor(made.key));
});
