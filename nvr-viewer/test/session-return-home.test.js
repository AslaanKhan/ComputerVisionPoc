// Opening the page when the session's org gives nothing any more (a support session was left, they were removed
// from the org): GET /api/me puts the person back in an org of their own, not on an empty page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp } from './helpers/identity-app.js';
import { roleId } from './helpers/tenancy-fixture.js';
import { seedOrg, seedMembership } from './helpers/db-seed.js';

let app; let home; let second; let userId; let person;

before(async () => {
  app = await openIdentityApp();
  userId = await app.addUser('owner@home.test', { member: true });
  home = (await app.t.admin.query("select id from app.orgs where slug = 'home'")).rows[0].id;
  second = await seedOrg(app.t.admin, { slug: 'second' });
  await app.addUser('co-owner@home.test', { member: true }); // the last Owner of an org cannot be removed
  await seedMembership(app.t.admin, second, userId, await roleId(app.t.admin, 'viewer'));
  person = await app.signIn('owner@home.test');
});
after(() => app.close());

const setActive = (orgId) => app.t.admin.query('update app.sessions set active_org_id = $2 where user_id = $1', [userId, orgId]);
const activeNow = async () => (await app.t.admin.query('select active_org_id from app.sessions where user_id = $1', [userId])).rows[0].active_org_id;
const me = async () => {
  const got = await person.call('GET', '/api/me');
  assert.equal(got.status, 200, JSON.stringify(got.body));
  return got.body.data;
};

test('a session without an org (after leaving a support session) opens in their own org', async () => {
  await setActive(null);
  const doc = await me();
  assert.equal(doc.capabilities.org.id, home);
  assert.deepEqual(doc.orgs.filter((o) => o.isActive).map((o) => o.id), [home]);
  assert.equal(await activeNow(), home, 'the requests after it act there too');
  assert.equal((await person.call('GET', '/api/probe/read')).body.data.org, home);
});

test('removed from the org they were in: the one they still have', async () => {
  await setActive(home);
  await app.t.admin.query('delete from app.memberships where user_id = $1 and org_id = $2', [userId, home]);
  assert.equal((await me()).capabilities.org.id, second);
});

test('an org of theirs is never swapped for another; without any org the page still says so', async () => {
  assert.equal((await me()).capabilities.org.id, second);
  assert.equal(await activeNow(), second);
  await app.t.admin.query('delete from app.memberships where user_id = $1', [userId]);
  assert.equal((await me()).capabilities, null);
});
