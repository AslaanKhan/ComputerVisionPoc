// Review fix M2 (2026-12-22): the JSON migration moves today's data only into the MoreYeahs org the
// migration or bootstrap made (top-level, a business org, created by no one), never into an org someone
// else made with that address; and the addresses "moreyeahs" and "platform" are reserved.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb } from './helpers/tenancy-fixture.js';
import { seedOrg, seedUser } from './helpers/db-seed.js';
import { ensureTargetOrg, findTargetOrg, trustedTargetOrgId } from '../src/migrate-json/org.js';
import { orgSlug } from '../src/platform/common.js';

let t;
const keys = { createForOrg: async () => {} };

before(async () => { t = await openTenancyDb(); });
after(() => t.close());

const remove = () => t.admin.query("delete from app.orgs where slug = 'moreyeahs'");

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

test('an org named moreyeahs that someone made is refused as the target', async () => {
  const staff = await seedUser(t.admin, 'staff@target.test');
  const org = await seedOrg(t.admin, { slug: 'moreyeahs', plan: 'business' });
  await t.admin.query('update app.orgs set created_by = $2 where id = $1', [org, staff]);
  const err = await refused(() => ensureTargetOrg(t.admin, keys));
  assert.match(err.message, /moreyeahs/i);
  assert.equal(await trustedTargetOrgId(t.admin), null, 'bootstrap does not make anyone its Owner either');
  await refused(() => findTargetOrg(t.admin));
  await remove();
});

test('an org named moreyeahs under a parent is refused as the target', async () => {
  const parent = await seedOrg(t.admin, { slug: 'some-integrator', kind: 'integrator', plan: 'business' });
  await seedOrg(t.admin, { slug: 'moreyeahs', plan: 'business', parent });
  await refused(() => ensureTargetOrg(t.admin, keys));
  await remove();
});

test('the migration\'s own org is found again on a rerun', async () => {
  const made = await ensureTargetOrg(t.admin, keys);
  assert.equal(made.created, true);
  const again = await ensureTargetOrg(t.admin, keys);
  assert.equal(again.orgId, made.orgId);
  assert.equal(await trustedTargetOrgId(t.admin), made.orgId);
});

test('the addresses moreyeahs and platform are reserved for new orgs', () => {
  for (const slug of ['moreyeahs', 'platform']) assert.equal(orgSlug.safeParse(slug).success, false, slug);
  assert.equal(orgSlug.safeParse('more-yeahs-2').success, true);
});
