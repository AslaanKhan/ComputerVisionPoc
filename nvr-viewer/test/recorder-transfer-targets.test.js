// Where a recorder may be moved (src/repos/recorder-transfer-targets.js) on PGlite: the list offers only what
// the move itself would accept. Someone who manages the integrator's customers (customers.manage, decision
// 2026-12-22) sees every active customer with all its sites; someone with recorders.manage only (an
// Installer) sees the customers where they manage a site themselves. Never another org's customer or a
// suspended org; nothing without integrator.transfer in the plan. Platform staff see every active org with
// all its sites. Someone who cannot manage the recorder is refused. The move agrees: the owner hands it to
// a customer they are not a member of; a suspended customer is refused.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createTransferTargets } from '../src/repos/recorder-transfer-targets.js';
import { createRecorderTransfer } from '../src/repos/recorder-transfer.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTenancyDb, makeOrg, actorFor, addMember } from './helpers/tenancy-fixture.js';
import { seedOrg, seedSite } from './helpers/db-seed.js';
import { staff } from './helpers/policy-fixture.js';

const PUB = 'aaaa0101';
let t; let A; let targets; let customer; let customerSites; let other; let otherSite; let lone; let loneSite; let gone;
let installer;

before(async () => {
  t = await openTenancyDb();
  A = await makeOrg(t, 'integrator-a', { publicId: PUB, plan: 'integrator', kind: 'integrator' });
  // An Installer of A: recorders.manage, no customers.manage.
  installer = await addMember(t.admin, A.org, 'installer@integrator-a.test', 'installer');
  // A's customer, where A's owner and the Installer are admins: two sites.
  customer = await seedOrg(t.admin, { slug: 'customer-shop', parent: A.org, plan: 'business' });
  customerSites = [await seedSite(t.admin, customer, 'Back office'), await seedSite(t.admin, customer, 'Front')];
  await addMember(t.admin, customer, 'owner@integrator-a.test', 'admin');
  await addMember(t.admin, customer, 'installer@integrator-a.test', 'admin');
  // A's customer where neither is a member, a suspended customer, and an org that is not A's customer.
  lone = await seedOrg(t.admin, { slug: 'customer-lone', parent: A.org, plan: 'business' });
  loneSite = await seedSite(t.admin, lone, 'Lone site');
  gone = await seedOrg(t.admin, { slug: 'customer-gone', parent: A.org, plan: 'business' });
  await seedSite(t.admin, gone, 'Gone site');
  await addMember(t.admin, gone, 'owner@integrator-a.test', 'admin');
  await t.admin.query("update app.orgs set status = 'suspended' where id = $1", [gone]);
  other = await seedOrg(t.admin, { slug: 'other-org', plan: 'business' });
  otherSite = await seedSite(t.admin, other, 'Elsewhere');
  await addMember(t.admin, other, 'owner@integrator-a.test', 'admin');
  targets = createTransferTargets({ sys: t.systemFor('src/repos/recorder-transfer-targets.js') });
});
after(() => t?.close());

/** What the route passes: the person's snapshot in another org. */
const snapshotOfFor = (userId) => async (orgId) => (await actorFor(t, orgId, userId)).snapshot;
const listFor = async (userId, principalExtra = {}) => {
  const actor = await actorFor(t, A.org, userId);
  return targets.list({ recorderId: PUB, actor: { ...actor, principal: { ...actor.principal, ...principalExtra } }, snapshotOf: snapshotOfFor(userId) });
};

test('whoever manages the integrator\'s customers sees every active customer with all its sites, by name', async () => {
  // Act
  const answer = await listFor(A.owner);

  // Assert
  assert.equal(answer.inPlan, true);
  assert.deepEqual(answer.items.map((i) => i.org.id).sort(), [customer, lone].sort(), 'not gone (suspended) or other (not a customer)');
  const shop = answer.items.find((i) => i.org.id === customer);
  assert.deepEqual(shop.sites, [{ id: customerSites[0], name: 'Back office' }, { id: customerSites[1], name: 'Front' }]);
  assert.equal(shop.org.slug, 'customer-shop');
  assert.deepEqual(answer.items.find((i) => i.org.id === lone).sites, [{ id: loneSite, name: 'Lone site' }], 'no membership needed');
});

test('an Installer (no customers.manage) sees only the customers where they manage a site themselves', async () => {
  const answer = await listFor(installer);
  assert.deepEqual(answer.items.map((i) => i.org.id), [customer]);
  assert.equal(answer.items[0].sites.length, 2);
});

test('someone who cannot manage the recorder is refused; an unknown recorder is not found', async () => {
  const err = await listFor(A.viewer).catch((e) => e);
  assert.ok(['NOT_FOUND', 'PERMISSION_DENIED'].includes(err.code), err.message);
  const actor = await actorFor(t, A.org, A.owner);
  const unknown = await targets.list({ recorderId: 'ffffffff', actor, snapshotOf: snapshotOfFor(A.owner) }).catch((e) => e);
  assert.equal(unknown.code, 'NOT_FOUND');
  const fromOther = await targets.list({ recorderId: PUB, actor: await actorFor(t, other, A.owner), snapshotOf: snapshotOfFor(A.owner) }).catch((e) => e);
  assert.equal(fromOther.code, 'NOT_FOUND', 'acting in another org');
});

test('without integrator.transfer in the plan nothing is offered, and the answer says so', async () => {
  await t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [A.org]);
  try {
    const answer = await listFor(A.owner);
    assert.deepEqual(answer, { items: [], inPlan: false });
  } finally {
    await t.admin.query("update app.orgs set plan_key = 'integrator' where id = $1", [A.org]);
  }
});

test('platform staff see every active org with all its sites, whatever their membership', async () => {
  // Act
  const answer = await listFor(A.owner, { amr: ['pwd', 'otp'], staff: staff('super_admin') });

  // Assert
  const ids = answer.items.map((i) => i.org.id);
  for (const id of [customer, lone, other]) assert.ok(ids.includes(id), id);
  assert.equal(ids.includes(gone), false, 'not a suspended org');
  assert.equal(ids.includes(A.org), false, 'not its own org');
  assert.deepEqual(answer.items.find((i) => i.org.id === other).sites, [{ id: otherSite, name: 'Elsewhere' }]);
});

test('staff signed in with a password alone are asked to confirm it\'s them for a non-customer target, not refused', async () => {
  // Arrange
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const transfer = createRecorderTransfer({ sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys });
  const actor = await actorFor(t, A.org, A.owner);
  const withStaff = { ...actor, principal: { ...actor.principal, staff: staff('super_admin') }, targetSnapshot: (await actorFor(t, other, A.owner)).snapshot };

  // Act
  const err = await transfer.transferRecorder({ recorderId: PUB, toOrgId: other, toSiteId: otherSite, actor: withStaff }).catch((e) => e);

  // Assert
  assert.equal(err.code, 'STEP_UP_REQUIRED');
  assert.equal((await t.admin.query('select org_id from app.recorders where public_id = $1', [PUB])).rows[0].org_id, A.org);
});

/** A transfer service whose second system() call (the move's transaction) first runs `meanwhile`. */
function transferWith(meanwhile) {
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const real = t.systemFor('src/repos/recorder-transfer.js');
  let calls = 0;
  const sys = { system: async (reason, fn) => { calls += 1; if (calls === 2 && meanwhile) await meanwhile(); return real.system(reason, fn); } };
  return createRecorderTransfer({ sys, orgKeys });
}
const ownerTo = async (org, principalExtra = {}) => {
  const actor = await actorFor(t, A.org, A.owner);
  return { ...actor, principal: { ...actor.principal, ...principalExtra }, targetSnapshot: (await actorFor(t, org, A.owner)).snapshot };
};
const STALE_SIGN_IN = { authAt: Date.UTC(2026, 11, 22, 5, 0, 0) }; // 90 minutes before the fixture's now

test('security check T-1: staff without a second factor, or out of scope, are offered no other org', async () => {
  const ids = async (extra) => (await listFor(A.owner, extra)).items.map((i) => i.org.id);
  const passwordOnly = await ids({ amr: ['pwd'], staff: staff('super_admin') });
  assert.equal(passwordOnly.includes(other), false, 'password only: no platform permission at all');
  assert.deepEqual(passwordOnly.sort(), [customer, lone].sort(), 'still their own customers, as a member');
  const outOfScope = await ids({ amr: ['pwd', 'otp'], ...STALE_SIGN_IN, staff: staff('super_admin', { orgScope: 'list', orgs: [] }) });
  assert.equal(outOfScope.includes(other), false, 'a stale sign-in does not open orgs outside the scope');
  const inScope = await ids({ amr: ['pwd', 'otp'], ...STALE_SIGN_IN, staff: staff('super_admin', { orgScope: 'list', orgs: [[other, false]] }) });
  assert.ok(inScope.includes(other), 'an org in the scope is offered (the move then asks to confirm it\'s you)');
});

test('security check T-1: out-of-scope staff moving to that org are refused, not asked to confirm it\'s them', async () => {
  const actor = await ownerTo(other, { amr: ['pwd', 'otp'], ...STALE_SIGN_IN, staff: staff('super_admin', { orgScope: 'list', orgs: [] }) });
  const err = await transferWith().transferRecorder({ recorderId: PUB, toOrgId: other, toSiteId: otherSite, actor }).catch((e) => e);
  assert.equal(err.code, 'STEP_UP_REQUIRED', 'the source side asks first: the sign-in is stale');
  const fresh = await ownerTo(other, { amr: ['pwd', 'otp'], staff: staff('super_admin', { orgScope: 'list', orgs: [] }) });
  const refused = await transferWith().transferRecorder({ recorderId: PUB, toOrgId: other, toSiteId: otherSite, actor: fresh }).catch((e) => e);
  assert.equal(refused.code, 'PERMISSION_DENIED');
});

test('security check T-3: rights from a support session never count; neither list nor move', async () => {
  const session = { support: { id: 'ss-1', orgId: A.org, mode: 'enter', via: 'platform', writeAllowed: true, expiresAt: Date.UTC(2027, 0, 1) } };
  assert.equal((await listFor(A.owner, session).catch((e) => e)).code, 'PERMISSION_DENIED');
  const err = await transferWith().transferRecorder({ recorderId: PUB, toOrgId: lone, toSiteId: loneSite, actor: await ownerTo(lone, session) }).catch((e) => e);
  assert.equal(err.code, 'PERMISSION_DENIED');
});

test('security check T-4: staff cannot move it into a suspended org either', async () => {
  const goneSite = (await t.admin.query('select id from app.sites where org_id = $1', [gone])).rows[0].id;
  const actor = await ownerTo(gone, { amr: ['pwd', 'otp'], staff: staff('super_admin') });
  const err = await transferWith().transferRecorder({ recorderId: PUB, toOrgId: gone, toSiteId: goneSite, actor }).catch((e) => e);
  assert.equal(err.code, 'PERMISSION_DENIED');
});

test('security check T-5: a site or target org changed after the move was allowed refuses it (STALE); nothing moves', async () => {
  const where = async () => (await t.admin.query('select org_id, site_id from app.recorders where public_id = $1', [PUB])).rows[0];
  const before = await where();
  const otherSiteOfA = await seedSite(t.admin, A.org, 'Second site');
  const siteMoved = await transferWith(() => t.admin.query('update app.recorders set site_id = $2 where public_id = $1', [PUB, otherSiteOfA]))
    .transferRecorder({ recorderId: PUB, toOrgId: lone, toSiteId: loneSite, actor: await ownerTo(lone) }).catch((e) => e);
  assert.equal(siteMoved.code, 'STALE');
  await t.admin.query('update app.recorders set site_id = $2 where public_id = $1', [PUB, before.site_id]);
  const suspended = await transferWith(() => t.admin.query("update app.orgs set status = 'suspended' where id = $1", [lone]))
    .transferRecorder({ recorderId: PUB, toOrgId: lone, toSiteId: loneSite, actor: await ownerTo(lone) }).catch((e) => e);
  await t.admin.query("update app.orgs set status = 'active' where id = $1", [lone]);
  assert.equal(suspended.code, 'STALE');
  assert.deepEqual(await where(), before);
});

test('the move agrees: a suspended customer is refused; the owner hands it to a customer they are not a member of', async () => {
  // Arrange
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'), masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  const transfer = createRecorderTransfer({ sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys });
  const actor = await actorFor(t, A.org, A.owner);
  const to = async (org) => ({ ...actor, targetSnapshot: (await actorFor(t, org, A.owner)).snapshot });
  const goneSite = (await t.admin.query('select id from app.sites where org_id = $1', [gone])).rows[0].id;

  // Act
  const suspended = await transfer.transferRecorder({ recorderId: PUB, toOrgId: gone, toSiteId: goneSite, actor: await to(gone) }).catch((e) => e);
  const moved = await transfer.transferRecorder({ recorderId: PUB, toOrgId: lone, toSiteId: loneSite, actor: await to(lone) });

  // Assert
  assert.equal(suspended.code, 'PERMISSION_DENIED');
  assert.equal(moved.toOrgId, lone);
  assert.deepEqual((await t.admin.query('select org_id, site_id from app.recorders where public_id = $1', [PUB])).rows[0], { org_id: lone, site_id: loneSite });
});
