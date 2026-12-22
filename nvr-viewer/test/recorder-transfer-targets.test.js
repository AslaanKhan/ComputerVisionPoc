// Where a recorder may be moved (src/repos/recorder-transfer-targets.js) on PGlite: the list offers only what
// the move itself would accept. An integrator's owner sees its customer orgs where they manage a site; not
// a customer they have no say in, not another integrator's customer, not a suspended org; nothing without
// integrator.transfer in the plan. Platform staff see every active org with all its sites. Someone who
// cannot manage the recorder is refused.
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
let t; let A; let targets; let customer; let customerSites; let other; let otherSite; let lone; let gone;

before(async () => {
  t = await openTenancyDb();
  A = await makeOrg(t, 'integrator-a', { publicId: PUB, plan: 'integrator', kind: 'integrator' });
  // A's customer, where A's owner is an admin: two sites.
  customer = await seedOrg(t.admin, { slug: 'customer-shop', parent: A.org, plan: 'business' });
  customerSites = [await seedSite(t.admin, customer, 'Back office'), await seedSite(t.admin, customer, 'Front')];
  await addMember(t.admin, customer, 'owner@integrator-a.test', 'admin');
  // A's customer where A's owner is not a member, a suspended customer, and an org that is not A's customer.
  lone = await seedOrg(t.admin, { slug: 'customer-lone', parent: A.org, plan: 'business' });
  await seedSite(t.admin, lone, 'Lone site');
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

test('an integrator\'s owner sees only its active customers where they manage a site, with those sites by name', async () => {
  // Act
  const answer = await listFor(A.owner);

  // Assert
  assert.equal(answer.inPlan, true);
  assert.deepEqual(answer.items.map((i) => i.org.id), [customer], 'not lone (no say), gone (suspended) or other (not a customer)');
  assert.deepEqual(answer.items[0].sites, [{ id: customerSites[0], name: 'Back office' }, { id: customerSites[1], name: 'Front' }]);
  assert.equal(answer.items[0].org.slug, 'customer-shop');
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
