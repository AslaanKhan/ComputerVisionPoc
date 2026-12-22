// Review fix (2026-12-22) to moving a recorder to another org (T7.7): the giver needs recorders.manage on
// the recorder's site through an active membership of the source org (not a grant), a recent sign-in,
// and, unless platform staff, the target must be the source org's own customer org.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRecorderTransfer } from '../src/repos/recorder-transfer.js';
import { openTenancyDb, makeOrg, actorFor, addMember, roleId, NOW } from './helpers/tenancy-fixture.js';
import { seedUser } from './helpers/db-seed.js';

let t; let A; let child; let stranger; let transfer;
const PUB = 'aaaa0101';
const noKeys = { encryptField: async () => { throw new Error('no secrets here'); }, decryptField: async () => null };

before(async () => {
  t = await openTenancyDb();
  A = await makeOrg(t, 'xfer-int', { kind: 'integrator', plan: 'integrator', publicId: PUB });
  child = await makeOrg(t, 'xfer-child', { publicId: 'bbbb0101' });
  stranger = await makeOrg(t, 'xfer-stranger', { publicId: 'cccc0101' });
  await t.admin.query('update app.orgs set parent_org_id = $1 where id = $2', [A.org, child.org]);
  transfer = createRecorderTransfer({ sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys: noKeys });
});
after(() => t.close());

const admin = async (orgId, userId) => t.admin.query(`insert into app.memberships (org_id, user_id, role_id)
  values ($1, $2, $3) on conflict do nothing`, [orgId, userId, await roleId(t.admin, 'admin')]);

async function actorOf(userId, target, { authAt = NOW } = {}) {
  const source = await actorFor(t, A.org, userId, { authAt });
  return { ...source, targetSnapshot: (await actorFor(t, target.org, userId)).snapshot };
}
const move = (actor, target) => transfer.transferRecorder({ recorderId: PUB, toOrgId: target.org,
  toSiteId: target.site, actor }).catch((e) => e);
const orgOfRecorder = async () => (await t.admin.query('select org_id from app.recorders where public_id = $1',
  [PUB])).rows[0].org_id;

test('recorders.manage held only through a grant in the source org is not enough', async () => {
  const outsider = await seedUser(t.admin, 'grant-installer@xfer.test');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, site_id, role_id,
    created_by) values ($1, 'user', $2, 'site', $3, $4, $5)`, [A.org, outsider, A.site,
    await roleId(t.admin, 'installer'), A.owner]);
  await admin(child.org, outsider);
  const err = await move(await actorOf(outsider, child), child);
  assert.equal(err.code, 'PERMISSION_DENIED');
  assert.equal(await orgOfRecorder(), A.org);
});

test('recorders.manage on the recorder alone (not its site) is not enough', async () => {
  const member = await addMember(t.admin, A.org, 'rec-installer@xfer.test', 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, recorder_id,
    role_id, created_by) values ($1, 'user', $2, 'recorder', $3, $4, $5)`, [A.org, member, A.recorder,
    await roleId(t.admin, 'installer'), A.owner]);
  await admin(child.org, member);
  assert.equal((await move(await actorOf(member, child), child)).code, 'PERMISSION_DENIED');
});

test('only to the source org\'s own customer org, and only after a recent sign-in', async () => {
  await admin(stranger.org, A.owner);
  await admin(child.org, A.owner);
  assert.equal((await move(await actorOf(A.owner, stranger), stranger)).code, 'PERMISSION_DENIED');
  const stale = await move(await actorOf(A.owner, child, { authAt: NOW - 3600e3 }), child);
  assert.equal(stale.code, 'STEP_UP_REQUIRED');
  assert.equal(await orgOfRecorder(), A.org);
  const moved = await move(await actorOf(A.owner, child), child);
  assert.equal(moved.toOrgId, child.org, moved.message);
  assert.equal(await orgOfRecorder(), child.org);
});
