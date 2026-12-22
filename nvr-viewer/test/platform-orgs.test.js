// T4.4: the platform orgs service on the real schema, with the tenancy world's staff.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy } from './fixtures/tenancy.js';
import { createOrgsService } from '../src/platform/orgs.js';

let t;
let world;
let service;
const audit = [];
const mail = [];
const NOW = Date.now();
const PUBLIC_URL = 'https://nvr.example.test/app';

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  service = createOrgsService({ sys: t.systemFor('src/platform/orgs.js'), publicUrl: PUBLIC_URL,
    audit: { write: (e) => { audit.push(e); } }, notify: { enqueue: async (_q, n) => { mail.push(n); } } });
});
after(async () => { await t?.close(); });

const actor = async (name, extra = {}) => ({ principal: await world.principal(name, { at: NOW, auth: extra.auth }),
  ctx: { now: NOW, ip: '203.0.113.7', requestId: 'r-2' } });
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const one = async (sql, params) => (await t.admin.query(sql, params)).rows[0];
const orgRow = (id) => one('select plan_key, status, parent_org_id, policy_version::int as v from app.orgs where id = $1', [id]);
const slugs = (page) => page.items.map((o) => o.slug).sort();

test('list: each staff member sees their own scope, searched, filtered and paged, with usage', async () => {
  const all = await service.list(await actor('super'), { limit: 200 });
  assert.deepEqual(slugs(all), ['acme', 'beta', 'closed', 'moreyeahs', 'platform', 'secureco', 'solo']);
  assert.deepEqual(slugs(await service.list(await actor('padmin'))), ['acme', 'beta', 'secureco']);
  assert.deepEqual(slugs(await service.list(await actor('support'))), ['acme']);
  const acme = all.items.find((o) => o.slug === 'acme');
  assert.deepEqual(acme.usage, { recorders: 2, cameras: 6, members: 6, customerOrgs: 0 });
  assert.equal(acme.parentName, 'SecureCo');
  assert.deepEqual(slugs(await service.list(await actor('super'), { q: 'CUR' })), ['secureco']);
  assert.deepEqual(slugs(await service.list(await actor('super'), { q: '%' })), [], 'wildcards are literal');
  assert.deepEqual(slugs(await service.list(await actor('super'), { status: 'suspended' })), ['closed']);
  assert.deepEqual(slugs(await service.list(await actor('super'), { parentId: world.ids.orgs.secureco })), ['acme', 'beta']);
  const first = await service.list(await actor('super'), { limit: 4 });
  const second = await service.list(await actor('super'), { limit: 4, cursor: first.nextCursor });
  assert.equal(second.nextCursor, null);
  assert.deepEqual([...slugs(first), ...slugs(second)].sort(), slugs(all));
  assert.equal(await code(service.list(await actor('acme-owner'))), 'PERMISSION_DENIED');
  assert.equal(await code(service.list(await actor('super'), { limit: 500 })), 'VALIDATION');
});

test('get: one org in scope with its usage against the plan limits', async () => {
  const acme = await service.get(await actor('padmin'), world.ids.orgs.acme);
  assert.equal(acme.planKey, 'business');
  assert.deepEqual(acme.usage.recorders, { used: 2, limit: 25 });
  assert.deepEqual(acme.usage.members, { used: 6, limit: 100 });
  const secureco = await service.get(await actor('super'), world.ids.orgs.secureco);
  assert.deepEqual(secureco.usage.customerOrgs, { used: 2, limit: 50 });
  assert.equal(await code(service.get(await actor('padmin'), world.ids.orgs.moreyeahs)), 'NOT_FOUND');
  assert.equal(await code(service.get(await actor('super'), 'nope')), 'NOT_FOUND');
});

test('create: a top-level org with an Owner invitation whose link is returned and mailed', async () => {
  const r = await service.create(await actor('super'), { name: 'New Co', slug: 'new-co', kind: 'business',
    plan: 'pro', ownerEmail: 'boss@newco.test' });
  assert.deepEqual([r.org.slug, r.org.kind, r.org.planKey, r.org.parentOrgId, r.org.status],
    ['new-co', 'business', 'pro', null, 'active']);
  const token = r.invitation.link.match(/^https:\/\/nvr\.example\.test\/app\/#\/invite\?token=([\w-]{43})$/)?.[1];
  assert.ok(token, r.invitation.link);
  const inv = await one(`select i.email::text, r.key, i.invited_by, i.expires_at from app.invitations i
    join app.roles r on r.id = i.role_id where i.token_hash = $1`, [createHash('sha256').update(token).digest()]);
  assert.deepEqual([inv.email, inv.key, inv.invited_by], ['boss@newco.test', 'owner', world.ids.users.super]);
  assert.equal(inv.expires_at.getTime(), NOW + 7 * 86400e3);
  assert.deepEqual(mail.at(-1), { to: 'boss@newco.test', template: 'invitation',
    params: { link: r.invitation.link, orgName: 'New Co', inviterName: 'super', days: 7 } });
  assert.ok(audit.some((e) => e.action === 'platform.org.create' && e.orgId === r.org.id && e.platformVisible));
});

test('create: under an integrator, scope, the customer-org limit and refusals', async () => {
  const padmin = await actor('padmin');
  const base = { name: 'Gamma', slug: 'gamma', kind: 'business', plan: 'business', ownerEmail: 'g@x.test' };
  const child = await service.create(padmin, { ...base, parentId: world.ids.orgs.secureco });
  assert.equal(child.org.parentOrgId, world.ids.orgs.secureco);
  await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, limit_value, reason, set_by)
    values ($1, 'limit.customerOrgs', true, 3, 'test cap', $2)`, [world.ids.orgs.secureco, world.ids.users.super]);
  const full = await service.create(padmin, { ...base, slug: 'delta', parentId: world.ids.orgs.secureco }).catch((e) => e);
  assert.deepEqual([full.code, full.details], ['LIMIT_REACHED', { limit: 3, used: 3 }]);
  const sup = await actor('super');
  const cases = [
    ['a list scope at the top level', padmin, { ...base, slug: 'top' }, 'PERMISSION_DENIED'],
    ['a parent outside the scope', await actor('support'), { ...base, slug: 'x-1', parentId: world.ids.orgs.secureco }, 'PERMISSION_DENIED'],
    ['a parent that is not an integrator', sup, { ...base, slug: 'x-2', parentId: world.ids.orgs.moreyeahs }, 'VALIDATION'],
    ['an integrator under a parent', sup, { ...base, slug: 'x-3', kind: 'integrator', parentId: world.ids.orgs.secureco }, 'VALIDATION'],
    ['the platform plan', sup, { ...base, slug: 'x-4', plan: 'internal' }, 'VALIDATION'],
    ['an unknown plan', sup, { ...base, slug: 'x-5', plan: 'gold' }, 'VALIDATION'],
    ['a platform org', sup, { ...base, slug: 'x-6', kind: 'platform' }, 'VALIDATION'],
    ['a slug taken', sup, { ...base, slug: 'acme' }, 'NAME_TAKEN'],
    ['a bad slug', sup, { ...base, slug: 'Bad Slug' }, 'VALIDATION'],
    ['a stale sign-in', await actor('super', { auth: 'stale' }), { ...base, slug: 'x-7' }, 'STEP_UP_REQUIRED'],
  ];
  for (const [name, who, input, want] of cases) assert.equal(await code(service.create(who, input)), want, name);
  assert.equal(await one(`select count(*)::int as n from app.orgs where slug like 'x-%' or slug = 'top'`)
    .then((r) => r.n), 0);
  await t.admin.query(`delete from app.org_feature_overrides where org_id = $1`, [world.ids.orgs.secureco]);
});

test('update: suspend and restore, plan and parent changes bump the org version; refusals', async () => {
  const sup = await actor('super');
  const solo = world.ids.orgs.solo;
  const v0 = (await orgRow(solo)).v;
  assert.equal((await service.update(sup, solo, { status: 'suspended', reason: 'unpaid' })).status, 'suspended');
  assert.ok((await orgRow(solo)).v > v0);
  await service.update(sup, solo, { status: 'active', plan: 'pro' });
  assert.deepEqual([(await orgRow(solo)).status, (await orgRow(solo)).plan_key], ['active', 'pro']);
  const v1 = (await orgRow(solo)).v;
  await service.update(sup, solo, { parentId: world.ids.orgs.secureco });
  assert.equal((await orgRow(solo)).parent_org_id, world.ids.orgs.secureco);
  assert.ok((await orgRow(solo)).v > v1);
  const moved = audit.findLast((e) => e.action === 'platform.org.update');
  assert.deepEqual(moved.details.changes, { parentOrgId: { from: null, to: world.ids.orgs.secureco } });

  const padmin = await actor('padmin');
  const cases = [
    ['a list scope moving to the top level', padmin, solo, { parentId: null }, 'PERMISSION_DENIED'],
    ['an org outside the scope', padmin, world.ids.orgs.moreyeahs, { status: 'suspended' }, 'NOT_FOUND'],
    ['the platform org', sup, world.ids.orgs.platform, { status: 'suspended' }, 'VALIDATION'],
    ['an integrator under a parent', sup, world.ids.orgs.secureco, { parentId: world.ids.orgs.secureco }, 'VALIDATION'],
    ['a business org as parent', sup, world.ids.orgs.acme, { parentId: world.ids.orgs.moreyeahs }, 'VALIDATION'],
    ['the platform plan', sup, world.ids.orgs.acme, { plan: 'internal' }, 'VALIDATION'],
    ['pending deletion by hand', sup, world.ids.orgs.acme, { status: 'pending_deletion' }, 'VALIDATION'],
    ['nothing to change', sup, world.ids.orgs.acme, {}, 'VALIDATION'],
    ['support (no manage)', await actor('support'), world.ids.orgs.acme, { status: 'suspended' }, 'PERMISSION_DENIED'],
  ];
  for (const [name, who, id, input, want] of cases) assert.equal(await code(service.update(who, id, input)), want, name);
  await service.update(sup, solo, { parentId: null });
  assert.equal((await orgRow(solo)).parent_org_id, null, 'super may move it back to the top level');
});
