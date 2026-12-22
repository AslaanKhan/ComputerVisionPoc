// Review fixes (2026-12-22): what other orgs share follows the receiving side's status. A grant to an org
// works only while that org is active, and a direct grant to a suspended member of the sharing org is dead,
// both for switching into the sharing org (sessions.setActiveOrg) and for "Shared with me"
// (app.shared_with_me()).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, roleId, addMember } from './helpers/tenancy-fixture.js';
import { createSessions } from '../src/identity/sessions.js';

let t; let sharer; let receiver; let sessions;

before(async () => {
  t = await openTenancyDb();
  sharer = await makeOrg(t, 'shares-a', { plan: 'enterprise' });
  receiver = await makeOrg(t, 'shares-b', { plan: 'enterprise' });
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_org_id, resource_type, site_id, role_id,
    created_by) values ($1, 'org', $2, 'site', $3, $4, $5)`, [sharer.org, receiver.org, sharer.site,
    await roleId(t.admin, 'live_only'), sharer.owner]);
  sessions = createSessions({ sys: t.systemFor('src/identity/sessions.js'), now: () => Date.now() });
});
after(() => t.close());

const switchInto = async (userId, orgId) => {
  const { session } = await sessions.create({ userId, amr: ['pwd'], ip: '203.0.113.7', userAgent: 'Test/1' });
  return sessions.setActiveOrg(session.id, userId, orgId);
};
const sharedWith = (userId) => t.db.tenant({ userId, orgIds: [], writeOrgId: null, requestId: 'r' },
  async (q) => (await q.query('select distinct org_id from app.shared_with_me()')).rows.map((r) => r.org_id));
const setStatus = (orgId, status) => t.admin.query('update app.orgs set status = $2 where id = $1', [orgId, status]);

test('an org grant passes on only while the receiving org is active', async () => {
  assert.equal(await switchInto(receiver.viewer, sharer.org), true);
  assert.deepEqual(await sharedWith(receiver.viewer), [sharer.org]);
  await setStatus(receiver.org, 'suspended');
  try {
    assert.equal(await switchInto(receiver.viewer, sharer.org), false);
    assert.deepEqual(await sharedWith(receiver.viewer), []);
  } finally {
    await setStatus(receiver.org, 'active');
  }
});

test('a direct grant to a suspended member of the sharing org is dead', async () => {
  const member = await addMember(t.admin, sharer.org, 'suspended@shares-a.test', 'viewer');
  await t.admin.query(`insert into app.grants (org_id, subject_type, subject_user_id, resource_type, role_id,
    created_by) values ($1, 'user', $2, 'org', $3, $4)`, [sharer.org, member, await roleId(t.admin, 'live_only'),
    sharer.owner]);
  await t.admin.query("update app.memberships set status = 'suspended' where org_id = $1 and user_id = $2",
    [sharer.org, member]);
  assert.equal(await switchInto(member, sharer.org), false);
});
