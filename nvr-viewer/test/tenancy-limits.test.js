// Counted limits (T4.1, spec §6.3): counted inside the creating transaction after locking the org row;
// over the limit is 409 LIMIT_REACHED with {limit, used}; cameras over the limit stay present but are not
// viewable. (The concurrency proof is in db-races.test.js, the Docker tier.)
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, addMember } from './helpers/tenancy-fixture.js';
import { seedCamera, seedOrg } from './helpers/db-seed.js';
import { checkLimit, camerasOverLimit, limitOf, COUNTED_LIMITS } from '../src/tenancy/limits.js';
import { createMembersService } from '../src/tenancy/members.js';

let t;
before(async () => { t = await openTenancyDb(); });
after(() => t.close());

const writeIn = (org, userId, fn) => t.db.tenant({ userId, orgIds: [org], writeOrgId: org }, fn);
const ents = async (org, userId) => (await actorFor(t, org, userId)).snapshot.entitlements;

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

test('the counted keys are the ones spec §6.3 names', () => {
  assert.deepEqual([...COUNTED_LIMITS].sort(), ['limit.apiKeys', 'limit.cameras', 'limit.customerOrgs',
    'limit.guestLinks', 'limit.members', 'limit.recorders', 'limit.views']);
});

test('recorders: at the limit the next one is refused with {limit, used}; under it the count is returned', async () => {
  const free = await makeOrg(t, 'lim-free', { plan: 'free' });
  const entitlements = await ents(free.org, free.owner);
  const err = await refused(() => writeIn(free.org, free.owner,
    (q) => checkLimit(q, { orgId: free.org, key: 'limit.recorders', entitlements })));
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.equal(err.status, 409);
  assert.deepEqual(err.details, { limit: 1, used: 1 });

  const biz = await makeOrg(t, 'lim-biz');
  const bizEnts = await ents(biz.org, biz.owner);
  const ok = await writeIn(biz.org, biz.owner, (q) => checkLimit(q, { orgId: biz.org, key: 'limit.recorders',
    entitlements: bizEnts }));
  assert.deepEqual(ok, { limit: 25, used: 1 });
  const many = await refused(() => writeIn(biz.org, biz.owner, (q) => checkLimit(q,
    { orgId: biz.org, key: 'limit.recorders', entitlements: bizEnts, adding: 25 })));
  assert.equal(many.code, 'LIMIT_REACHED');
});

test('unlimited needs no count; a limit outside a write transaction is a programming error', async () => {
  const ent = await makeOrg(t, 'lim-ent', { plan: 'enterprise' });
  const entitlements = await ents(ent.org, ent.owner);
  assert.deepEqual(await writeIn(ent.org, ent.owner,
    (q) => checkLimit(q, { orgId: ent.org, key: 'limit.recorders', entitlements })), { limit: null, used: null });
  await assert.rejects(t.db.tenant({ userId: ent.owner, orgIds: [ent.org] },
    (q) => checkLimit(q, { orgId: ent.org, key: 'limit.customerOrgs', entitlements })), TypeError); // limit 0 here
  await assert.rejects(writeIn(ent.org, ent.owner,
    (q) => checkLimit(q, { orgId: ent.org, key: 'limit.storageGb', entitlements })), TypeError);
});

test('members: active members plus pending invitations; expired, accepted and suspended do not count', async () => {
  const pro = await makeOrg(t, 'lim-pro', { plan: 'pro' }); // 4 members, limit 10
  const invite = (email, expires = "now() + interval '7 days'", extra = '') => t.admin.query(`insert into
    app.invitations (org_id, email, role_id, token_hash, invited_by, expires_at${extra ? ', revoked_at' : ''})
    select $1, $2, id, uuid_send(uuidv7()), $3, ${expires}${extra ? ', now()' : ''} from app.roles
    where key = 'viewer' and org_id is null`, [pro.org, email, pro.owner]);
  await invite('pending@x.test');
  await invite('expired@x.test', "now() - interval '1 day'");
  await invite('revoked@x.test', "now() + interval '1 day'", 'revoked');
  const suspended = await addMember(t.admin, pro.org, 'suspended@lim-pro.test', 'viewer');
  await t.admin.query("update app.memberships set status = 'suspended' where user_id = $1", [suspended]);
  const entitlements = await ents(pro.org, pro.owner);
  const used = await writeIn(pro.org, pro.owner, (q) => checkLimit(q, { orgId: pro.org, key: 'limit.members',
    entitlements }));
  assert.deepEqual(used, { limit: 10, used: 5 });
});

test('views: other people\'s personal views count, though RLS hides them from the caller', async () => {
  const free = await makeOrg(t, 'lim-views', { plan: 'free' }); // limit 5
  for (let i = 0; i < 5; i += 1) {
    await t.admin.query(`insert into app.views (org_id, slug, name, layout, tiles, owner_user_id)
      values ($1, $2, 'V', 1, '[]', $3)`, [free.org, `v${i}`, i % 2 ? free.viewer : null]);
  }
  const entitlements = await ents(free.org, free.owner);
  const err = await refused(() => writeIn(free.org, free.owner, (q) => checkLimit(q,
    { orgId: free.org, key: 'limit.views', entitlements })));
  assert.deepEqual(err.details, { limit: 5, used: 5 });
});

test('guest links and API keys: only live ones count', async () => {
  const biz = await makeOrg(t, 'lim-links');
  const link = (from, until, revoked = false) => t.admin.query(`insert into app.share_links (org_id, token_hash,
    resource_type, camera_id, permissions, valid_from, valid_until, created_by, revoked_at)
    values ($1, uuid_send(uuidv7()), 'camera', $2, '{live.view}', ${from}, ${until}, $3, ${revoked ? 'now()' : 'null'})`,
  [biz.org, biz.cameras[0], biz.owner]);
  await link('now()', "now() + interval '1 day'");
  await link('now()', "now() + interval '1 day'", true);
  await link("now() - interval '2 days'", "now() - interval '1 day'");
  const key = (name, extra) => t.admin.query(`insert into app.api_keys (org_id, name, prefix, secret_hash, scopes,
    created_by, expires_at, revoked_at) values ($1, $2, $2, '\\x00', '{live.view}', $3, ${extra})`,
  [biz.org, name, biz.owner]);
  await key('k-live', 'null, null');
  await key('k-expired', "now() - interval '1 day', null");
  await key('k-revoked', 'null, now()');
  const entitlements = await ents(biz.org, biz.owner);
  const [links, keys] = await writeIn(biz.org, biz.owner, async (q) => [
    await checkLimit(q, { orgId: biz.org, key: 'limit.guestLinks', entitlements }),
    await checkLimit(q, { orgId: biz.org, key: 'limit.apiKeys', entitlements })]);
  assert.deepEqual(links, { limit: 100, used: 1 });
  assert.deepEqual(keys, { limit: 5, used: 1 });
});

test('customer orgs: counted from the parent (run where the children are visible)', async () => {
  const parent = await seedOrg(t.admin, { slug: 'lim-int', kind: 'integrator', plan: 'integrator' });
  const owner = await addMember(t.admin, parent, 'owner@lim-int.test', 'owner');
  await seedOrg(t.admin, { slug: 'lim-child-a', parent, plan: 'pro' });
  const entitlements = await ents(parent, owner);
  const used = await t.db.system('policy-load', (q) => checkLimit(q, { orgId: parent, key: 'limit.customerOrgs',
    entitlements }));
  assert.deepEqual(used, { limit: 50, used: 1 });
});

test('cameras over the limit: the newest present ones, in first-seen order; absent ones do not count', async () => {
  const free = await makeOrg(t, 'lim-cams', { plan: 'free' }); // 2 cameras, limit 8
  const extra = [];
  for (let no = 3; no <= 10; no += 1) {
    extra.push(await seedCamera(t.admin, free.org, free.recorder, no));
    await t.admin.query(`update app.cameras set first_seen_at = now() + make_interval(secs => $2) where id = $1`,
      [extra.at(-1), no]);
  }
  await t.admin.query('update app.cameras set present = false where id = $1', [extra[0]]);
  const entitlements = await ents(free.org, free.owner);
  const over = await t.db.tenant({ userId: free.owner, orgIds: [free.org] },
    (q) => camerasOverLimit(q, { orgId: free.org, entitlements }));
  assert.deepEqual(over, [extra.at(-1)]);
  assert.equal(limitOf(entitlements, 'limit.cameras'), 8);
});

test('reactivating a suspended member is counted against limit.members', async () => {
  const free = await makeOrg(t, 'lim-react', { plan: 'free' }); // 4 members, limit 3
  const members = createMembersService({ db: t.db });
  const owner = await actorFor(t, free.org, free.owner);
  await t.admin.query("update app.memberships set status = 'suspended' where user_id = any($1)",
    [[free.viewer, free.operator]]);
  const err = await refused(async () => {
    await members.patch(owner, free.viewer, { status: 'active' });
    await members.patch(owner, free.operator, { status: 'active' });
  });
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual(err.details, { limit: 3, used: 3 });
});

test('app.count_views answers only for the org the transaction writes to', async () => {
  const a = await makeOrg(t, 'lim-cv-a');
  const b = await makeOrg(t, 'lim-cv-b');
  await assert.rejects(writeIn(a.org, a.owner, (q) => q.query('select app.count_views($1)', [b.org])),
    (err) => err.code === '42501');
  await assert.rejects(t.db.tenant({ userId: a.owner, orgIds: [a.org] },
    (q) => q.query('select app.count_views($1)', [a.org])), (err) => err.code === '42501');
});
