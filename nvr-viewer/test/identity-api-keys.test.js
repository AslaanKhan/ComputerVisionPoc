// API keys (spec §8.3, §12.3, T7.3): management (apiKeys.manage, scopes a key may hold and the creator
// holds, sites, limit.apiKeys, the key shown once and only its hash stored), bearer authentication (the
// principal can() judges, constant-time match, revoked / expired / suspended org, 600 a minute), and the
// routes.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { makeOrg, actorFor } from './helpers/tenancy-fixture.js';
import { openInvitationWorld } from './helpers/invitation-world.js';
import { callRoute } from './helpers/route-call.js';
import { createApiKeys, apiKeySource, ApiKeyError, KEY_RATE } from '../src/identity/api-keys.js';
import { apiKeyRoutes } from '../src/web/apikey-routes.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { can } from '../src/policy/can.js';

let w; let t; let acme; let keys; let audits;

before(async () => {
  w = await openInvitationWorld();
  t = w.t;
  acme = await makeOrg(t, 'acme-k', { plan: 'business' }); // limit.apiKeys 5
  audits = [];
  keys = createApiKeys({ db: t.db, sys: t.systemFor('src/identity/api-keys.js'), throttle: w.throttle,
    audit: { write: async (e) => { audits.push(e); } } });
});
after(() => t.close());

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}
const ownerOf = (org) => actorFor(t, org.org, org.owner, { now: Date.now() });
const sha = (s) => createHash('sha256').update(s, 'utf8').digest();

test('create shows the key once and stores only the hash of its secret; list never shows it', async () => {
  const made = await keys.create(await ownerOf(acme), { name: 'Wall display', scopes: ['recorders.read', 'live.view'] });
  const m = /^nvrk_([a-z2-7]{8})_([A-Za-z0-9_-]{43})$/.exec(made.key);
  assert.ok(m, made.key);
  const { rows: [row] } = await t.admin.query('select prefix, secret_hash from app.api_keys where id = $1', [made.id]);
  assert.equal(row.prefix, m[1]);
  assert.deepEqual(Buffer.from(row.secret_hash), sha(m[2]));
  const listed = (await keys.list(await ownerOf(acme))).find((k) => k.id === made.id);
  assert.equal(listed.prefix, m[1]);
  assert.equal(listed.active, true);
  assert.ok(!JSON.stringify(listed).includes(m[2]));
  assert.equal(audits.at(-1).action, 'api_key.create');
  assert.ok(!JSON.stringify(audits).includes(m[2]));
});

test('a key cannot hold management or sensitive permissions, nor more than its creator', async () => {
  const owner = await ownerOf(acme);
  for (const scope of ['members.manage', 'apiKeys.manage', 'org.owner', 'not.a.permission']) {
    const err = await refused(() => keys.create(owner, { name: 'x', scopes: ['live.view', scope] }));
    assert.equal(err.code, 'VALIDATION', scope);
    assert.deepEqual(err.details.scopes, [scope]);
  }
  const { rows: [role] } = await t.admin.query(`insert into app.roles (org_id, name, scope) values ($1, 'Key maker', 'org') returning id`, [acme.org]);
  await t.admin.query(`insert into app.role_permissions (role_id, org_id, permission) values ($1, $2, 'apiKeys.manage'), ($1, $2, 'live.view')`, [role.id, acme.org]);
  await t.admin.query('update app.memberships set role_id = $1 where org_id = $2 and user_id = $3', [role.id, acme.org, acme.viewer]);
  const maker = await actorFor(t, acme.org, acme.viewer, { now: Date.now() });
  await keys.create(maker, { name: 'live only', scopes: ['live.view'] });
  assert.equal((await refused(() => keys.create(maker, { name: 'more', scopes: ['live.view', 'playback.view'] }))).code, 'ESCALATION');
});

test('sites must be the org\'s; the expiry must be in the future; operators cannot make keys', async () => {
  const owner = await ownerOf(acme);
  const other = await makeOrg(t, 'other-k');
  assert.equal((await refused(() => keys.create(owner, { name: 'x', scopes: ['live.view'], siteIds: [other.site] }))).code, 'VALIDATION');
  assert.equal((await refused(() => keys.create(owner, { name: 'x', scopes: ['live.view'], expiresAt: new Date(Date.now() - 1000).toISOString() }))).code, 'VALIDATION');
  const operator = await actorFor(t, acme.org, acme.operator, { now: Date.now() });
  assert.equal((await refused(() => keys.create(operator, { name: 'x', scopes: ['live.view'] }))).status, 403);
});

test('a stale sign-in is asked to step up (apiKeys.manage is sensitive)', async () => {
  const stale = await actorFor(t, acme.org, acme.owner, { now: Date.now(), authAt: Date.now() - 3600e3 });
  assert.equal((await refused(() => keys.create(stale, { name: 'x', scopes: ['live.view'] }))).code, 'STEP_UP_REQUIRED');
});

test('limit.apiKeys counts live keys', async () => {
  const org = await makeOrg(t, 'lim-k', { plan: 'business' });
  const owner = await ownerOf(org);
  for (let i = 0; i < 5; i += 1) await keys.create(owner, { name: `k${i}`, scopes: ['live.view'] });
  const err = await refused(() => keys.create(owner, { name: 'k5', scopes: ['live.view'] }));
  assert.equal(err.code, 'LIMIT_REACHED');
  assert.deepEqual(err.details, { limit: 5, used: 5 });
});

test('a bearer key gives an apiKey principal that can() judges by its scopes, on its sites only', async () => {
  const owner = await ownerOf(acme);
  const made = await keys.create(owner, { name: 'site key', scopes: ['live.view', 'recorders.read'], siteIds: [acme.site] });
  const source = apiKeySource({ apiKeys: keys, ipOf: () => '203.0.113.60' });
  const found = await source({ headers: { authorization: `Bearer ${made.key}` } });
  assert.equal(found.principal.kind, 'apiKey');
  assert.equal(found.orgId, acme.org);
  assert.equal(found.principalKey, `key:${made.id}`);
  assert.equal(found.snapshotUserId, null);
  assert.deepEqual(found.principal.apiKey.siteIds, [acme.site]);
  const { snapshot } = await t.db.system('policy-load', (q) => readSnapshot(q, { orgId: acme.org, userId: null, now: Date.now() }));
  const ctx = { now: Date.now(), ip: '203.0.113.60' };
  const cam = { type: 'camera', orgId: acme.org, cameraId: acme.cameras[0] };
  assert.equal(can(found.principal, 'live.view', cam, ctx, snapshot).allow, true);
  assert.equal(can(found.principal, 'playback.view', cam, ctx, snapshot).allow, false);
  assert.equal(can(found.principal, 'recorders.read', { type: 'org', orgId: acme.org }, ctx, snapshot).allow, false);
  const { rows: [k] } = await t.admin.query('select last_used_at, host(last_used_ip) as ip from app.api_keys where id = $1', [made.id]);
  assert.ok(k.last_used_at);
  assert.equal(k.ip, '203.0.113.60');
});

test('a wrong secret, a revoked or expired key, or a suspended org gives nothing', async () => {
  const owner = await ownerOf(acme);
  const made = await keys.create(owner, { name: 'temp', scopes: ['live.view'] });
  const [, prefix] = /^nvrk_([a-z2-7]{8})_/.exec(made.key);
  assert.equal(await keys.principalFor(`nvrk_${prefix}_${'A'.repeat(43)}`), null);
  assert.equal(await keys.principalFor('nvrk_short'), null);
  assert.equal(await keys.principalFor(undefined), null);
  const source = apiKeySource({ apiKeys: keys, ipOf: () => '203.0.113.61' });
  assert.equal(await source({ headers: { authorization: `Basic ${made.key}` } }), null);
  await t.admin.query("update app.orgs set status = 'suspended' where id = $1", [acme.org]);
  try { assert.equal(await keys.principalFor(made.key), null); } finally {
    await t.admin.query("update app.orgs set status = 'active' where id = $1", [acme.org]);
  }
  await t.admin.query("update app.api_keys set expires_at = now() - interval '1 second' where id = $1", [made.id]);
  assert.equal(await keys.principalFor(made.key), null);
  await t.admin.query('update app.api_keys set expires_at = null where id = $1', [made.id]);
  assert.ok(await keys.principalFor(made.key));
  await keys.revoke(owner, made.id);
  assert.equal(await keys.principalFor(made.key), null);
  assert.equal((await refused(() => keys.revoke(owner, made.id))).code, 'NOT_FOUND');
});

test('600 requests a minute per key, then RATE_LIMITED', async () => {
  const few = createApiKeys({ db: t.db, sys: t.systemFor('src/identity/api-keys.js'), throttle: {
    hit: async (rule) => { assert.deepEqual({ limit: rule.limit, windowMs: rule.windowMs }, { ...KEY_RATE }); return { allowed: false, retryAfter: 12 }; },
  } });
  const made = await keys.create(await ownerOf(acme), { name: 'busy', scopes: ['live.view'] });
  const err = await refused(() => few.principalFor(made.key));
  assert.ok(err instanceof ApiKeyError);
  assert.equal(err.status, 429);
  assert.equal(err.retryAfter, 12);
});

test('routes: apiKeys.manage on the org, 201 {id, key}, list, delete, :org checked', async () => {
  const routes = apiKeyRoutes({ apiKeys: keys });
  const path = `/api/orgs/${acme.org}/api-keys`;
  for (const [m, p] of [['GET', path], ['POST', path], ['DELETE', `${path}/x`]]) {
    assert.equal(routes.find((r) => r.method === m && r.pattern.test(p)).access.perm, 'apiKeys.manage');
  }
  const a = await ownerOf(acme);
  const context = { principal: a.principal, snap: a.snapshot, policyCtx: a.ctx };
  const made = await callRoute(routes, 'POST', path, { body: { name: 'route key', scopes: ['live.view'] }, context });
  assert.equal(made.statusCode, 201);
  assert.deepEqual(Object.keys(made.body.data).sort(), ['id', 'key']);
  const list = await callRoute(routes, 'GET', path, { context });
  assert.ok(list.body.data.some((k) => k.id === made.body.data.id));
  assert.equal((await callRoute(routes, 'DELETE', `${path}/${made.body.data.id}`, { context })).statusCode, 204);
  const other = await makeOrg(t, 'other-k2');
  assert.equal((await callRoute(routes, 'GET', `/api/orgs/${other.org}/api-keys`, { context })).statusCode, 404);
  const bad = await callRoute(routes, 'POST', path, { body: { name: 'x', scopes: ['members.manage'] }, context });
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.body.code, 'VALIDATION');
});
