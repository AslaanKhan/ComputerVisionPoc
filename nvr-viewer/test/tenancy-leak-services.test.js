// T3.19 / T5.9 / spec §14.4 points 1, 4, 6, 7 at the service level: the tenancy services, the repositories and
// the platform services, called as Acme's people (and as staff and an integrator) with Beta's and Solo's ids.
// A foreign id is NOT_FOUND (or refused), never a change; a list never carries a foreign id or name.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createSecretKey } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildLeakWorld, ROUTE_IDS } from './helpers/leak-world.js';
import { DAY, IPS } from './fixtures/tenancy.js';
import { readSnapshot } from '../src/policy/snapshot.js';
import { createMembersService } from '../src/tenancy/members.js';
import { createRolesService } from '../src/tenancy/roles.js';
import { createGroupsService } from '../src/tenancy/groups.js';
import { createGrantsService } from '../src/tenancy/grants.js';
import { createSitesService } from '../src/tenancy/sites.js';
import { createOrgsService as createTenantOrgs } from '../src/tenancy/orgs.js';
import { createSharedWithMe } from '../src/tenancy/shared.js';
import { createShareLinks } from '../src/tenancy/share-links.js';
import { createThrottle } from '../src/identity/throttle.js';
import { createAuditLog } from '../src/audit/query.js';
import { createOrgKeys } from '../src/crypto/org-keys.js';
import { createRecordersPg } from '../src/repos/recorders.pg.js';
import { createBookmarksPg } from '../src/repos/bookmarks.pg.js';
import { createEvidencePg } from '../src/repos/evidence.pg.js';
import { createViewsPg } from '../src/repos/views.pg.js';
import { createToursPg } from '../src/repos/tours.pg.js';
import { createOrgsService as createPlatformOrgs } from '../src/platform/orgs.js';
import { createSupportSessions } from '../src/platform/support-sessions.js';
import { createIntegratorService } from '../src/platform/integrators.js';
import { createFleetService } from '../src/platform/fleet.js';
import { createOrgSupport } from '../src/platform/org-support.js';
import { createOrgApprovals } from '../src/platform/approvals.js';

let t;
let world;
let foreign = [];
const svc = {};
const ACME_PEOPLE = ['acme-owner', 'acme-admin', 'acme-operator', 'acme-viewer', 'acme-guard', 'acme-contractor'];

before(async () => {
  t = await openTestDb();
  const leak = await buildLeakWorld(t);
  world = leak.world;
  const only = (await t.admin.query(`select u.id from app.users u where exists (select 1 from app.memberships m where m.user_id = u.id
      and m.org_id = any($1::uuid[])) and not exists (select 1 from app.memberships m where m.user_id = u.id and m.org_id <> all($1::uuid[]))`,
  [[world.ids.orgs.beta, world.ids.orgs.solo]])).rows.map((r) => r.id);
  foreign = [...await leak.foreignIds('beta'), ...await leak.foreignIds('solo'), ...only];
  const deps = { db: t.db, audit: { write: async () => {} } };
  Object.assign(svc, {
    members: createMembersService(deps), roles: createRolesService(deps), groups: createGroupsService(deps),
    grants: createGrantsService(deps), sites: createSitesService(deps), orgs: createTenantOrgs(deps),
    shared: createSharedWithMe({ db: t.db }), auditLog: createAuditLog(deps),
    links: createShareLinks({ ...deps, sys: t.systemFor('src/tenancy/share-links.js'), publicUrl: 'https://nvr.example.test',
      throttle: createThrottle({ db: t.systemFor('src/identity/throttle.js') }) }),
    orgSupport: createOrgSupport(deps), approvals: createOrgApprovals(deps),
  });
  const orgKeys = createOrgKeys({ db: t.systemFor('src/crypto/org-keys.js'),
    masterKey: { kekId: 'file:v1', version: 1, key: createSecretKey(randomBytes(32)) } });
  Object.assign(svc, {
    recorders: createRecordersPg({ db: t.db, system: t.systemFor('src/repos/recorders.pg.js'), orgKeys }),
    bookmarks: createBookmarksPg({ db: t.db }), evidence: createEvidencePg({ db: t.db }),
    views: createViewsPg({ db: t.db }), tours: createToursPg({ db: t.db }),
    platformOrgs: createPlatformOrgs({ sys: t.systemFor('src/platform/orgs.js'), orgKeys }),
    sessions: createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js') }),
    integrators: createIntegratorService({ sys: t.systemFor('src/platform/integrators.js'), orgKeys }),
    fleet: createFleetService({ sys: t.systemFor('src/platform/fleet.js') }),
  });
});
after(async () => { await t?.close(); });

const ids = () => world.ids;
const org = (k) => ids().orgs[k];
const code = (promise) => Promise.resolve().then(() => promise).then(() => 'OK', (err) => err?.code ?? err?.message ?? 'refused');
/** An org member, as the tenancy services take them. */
async function actor(user, orgKey) {
  const principal = await world.principal(user, { at: DAY });
  const { snapshot } = await t.systemFor('src/policy/snapshot.js').system('policy-load',
    (q) => readSnapshot(q, { orgId: org(orgKey), userId: ids().users[user], now: DAY }));
  return { principal: { ...principal, sessionId: undefined }, snapshot, ctx: { now: DAY, ip: IPS.office, requestId: 'leak' } };
}
const staff = async (user) => ({ principal: await world.principal(user, { at: DAY }), ctx: { now: DAY, ip: IPS.office } });
/** The foreign ids found in an answer (its JSON). */
const leaked = (answer) => { const text = JSON.stringify(answer) ?? ''; return foreign.filter((id) => text.includes(id)); };
const scope = (orgKey, user = 'acme-owner') => ({ orgIds: [org(orgKey)], writeOrgId: org(orgKey), userId: ids().users[user], requestId: 'leak' });
const count = async (sql, params) => (await t.admin.query(sql, params)).rows[0].n;

test('tenancy lists, for every Acme member, carry no Beta or Solo id or name', async () => {
  const found = [];
  for (const user of ACME_PEOPLE) {
    const a = await actor(user, 'acme');
    for (const [name, call] of Object.entries({
      members: () => svc.members.list(a), roles: () => svc.roles.list(a), groups: () => svc.groups.list(a),
      grants: () => svc.grants.list(a), sites: () => svc.sites.list(a), org: () => svc.orgs.get(a),
      links: () => svc.links.list(a), audit: () => svc.auditLog.list(a), support: () => svc.orgSupport.list(a),
      approvals: () => svc.approvals.list(a),
    })) {
      const answer = await call().catch((err) => ({ refused: err.code }));
      const hits = leaked(answer);
      if (hits.length) found.push(`${user} ${name}: ${hits.join(', ')}`);
    }
  }
  assert.deepEqual(found, []);
});

test('tenancy changes with Beta\'s ids are NOT_FOUND (never a 403: no existence leak) and change nothing', async () => {
  // Approval requests are a plan feature: switch it on for Acme (and its parent's ceiling) so approve/deny are judged.
  await t.admin.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, reason, set_by)
    select o, 'support.approvalRequired', true, 'leak suite', $3 from unnest(array[$1, $2]::uuid[]) o on conflict do nothing`,
  [org('acme'), org('secureco'), ids().users.super]);
  const a = await actor('acme-owner', 'acme');
  const beta = (await t.admin.query(`select (select id from app.groups where org_id = $1 limit 1) as grp,
      (select id from app.roles where org_id = $1 limit 1) as role, (select id from app.grants where org_id = $1 limit 1) as grant_id,
      (select id from app.share_links where org_id = $1 limit 1) as link, (select id from app.support_sessions where org_id = $1 limit 1) as ss,
      (select id from app.approval_requests where org_id = $1 limit 1) as ar`, [org('beta')])).rows[0];
  const betaViewer = ids().users['beta-viewer'];
  const betaSite = ids().sites['beta/Main'];
  const attempts = {
    'members.patch': () => svc.members.patch(a, betaViewer, { status: 'suspended' }),
    'members.remove': () => svc.members.remove(a, betaViewer),
    'roles.patch': () => svc.roles.patch(a, beta.role, { name: 'x', permissions: ['live.view'] }),
    'roles.remove': () => svc.roles.remove(a, beta.role),
    'groups.patch': () => svc.groups.patch(a, beta.grp, { name: 'x' }),
    'groups.remove': () => svc.groups.remove(a, beta.grp),
    'groups.setMembers': () => svc.groups.setMembers(a, beta.grp, { userIds: [] }),
    'grants.revoke': () => svc.grants.revoke(a, beta.grant_id),
    'grants.patch': () => svc.grants.patch(a, beta.grant_id, { note: 'x' }),
    'grants.create on B1': () => svc.grants.create(a, { subject: { type: 'user', id: ids().users['acme-viewer'] },
      resource: { type: 'recorder', id: ids().recorders.B1.id }, roleId: beta.role }),
    'sites.patch': () => svc.sites.patch(a, betaSite, { name: 'x' }),
    'sites.remove': () => svc.sites.remove(a, betaSite),
    'sites.moveRecorder B1 here': () => svc.sites.moveRecorder(a, ids().recorders.B1.id, ids().sites['acme/Main']),
    'sites.moveRecorder A1 to Beta': () => svc.sites.moveRecorder(a, ids().recorders.A1.id, betaSite),
    'links.revoke': () => svc.links.revoke(a, beta.link),
    'orgSupport.end': () => svc.orgSupport.end(a, beta.ss),
    'approvals.approve': () => svc.approvals.approve(a, beta.ar),
    'approvals.deny': () => svc.approvals.deny(a, beta.ar),
  };
  const state = () => t.admin.query(`select (select count(*) from app.memberships where org_id = $1 and status = 'active')::int m,
    (select count(*) from app.groups where org_id = $1)::int g, (select count(*) from app.roles where org_id = $1)::int r,
    (select count(*) from app.grants where org_id = $1 and revoked_at is null)::int gr, (select count(*) from app.sites where org_id = $1)::int s,
    (select site_id from app.recorders where public_id = 'b1000001') b1, (select site_id from app.recorders where public_id = 'a1000001') a1`, [org('beta')]).then((r) => r.rows[0]);
  const before = await state();
  const accepted = [];
  const codes = {};
  for (const [name, call] of Object.entries(attempts)) { const c = await code(call()); codes[name] = c; if (c === 'OK') accepted.push(name); }
  assert.deepEqual(accepted, []);
  assert.deepEqual(Object.entries(codes).filter(([, c]) => c !== 'NOT_FOUND'), [], 'each one NOT_FOUND');
  assert.deepEqual(await state(), before, 'Beta is untouched');
});

test('shared with me: acme-viewer sees B1 camera 1 from Beta and nothing else of Beta; it ends with the grant', async () => {
  // shared_with_me() judges validity by the database clock: put the grant's end an hour from now.
  const grantEnd = (sql) => t.admin.query(`update app.grants set valid_until = ${sql} where org_id = $1 and subject_user_id = $2`,
    [org('beta'), ids().users['acme-viewer']]);
  await grantEnd("now() + interval '1 hour'");
  const a = await actor('acme-viewer', 'acme');
  const mine = await svc.shared.list(a);
  const text = JSON.stringify(mine);
  assert.ok(text.includes(org('beta')), 'the grant from Beta is listed');
  const other = foreign.filter((id) => text.includes(id) && id !== org('beta') && id !== ids().recorders.B1.publicId);
  assert.deepEqual(other, [], 'only the org and the recorder of the grant');
  await grantEnd("now() - interval '1 minute'");
  const gone = JSON.stringify(await svc.shared.list(a));
  assert.ok(!gone.includes(ids().recorders.B1.publicId), 'past valid_until, gone');
  for (const user of ['acme-owner', 'acme-operator', 'acme-guard']) {
    assert.ok(!JSON.stringify(await svc.shared.list(await actor(user, 'acme'))).includes(org('beta')), user);
  }
});

test('repositories in Acme\'s scope: no foreign rows, foreign ids are not there, foreign rows are not changed', async () => {
  const s = scope('acme');
  const recorders = svc.recorders.forScope(s, { entitlements: { get: () => ({ enabled: true, limit: null }) } });
  assert.ok((await svc.recorders.forScope(scope('beta', 'beta-owner')).get('b1000001')), 'Beta reads its own (warms the cache)');
  const lists = {
    recorders: await recorders.list(), bookmarks: await svc.bookmarks.forScope(s).list(),
    evidence: await svc.evidence.forScope(s).loadAll(), views: await svc.views.forScope(s).list(), tours: await svc.tours.forScope(s).list(),
  };
  assert.deepEqual(Object.entries(lists).filter(([, v]) => leaked(v).length).map(([k]) => k), []);
  assert.equal(await recorders.get('b1000001'), null, 'not through the cache either');
  assert.equal(await svc.bookmarks.forScope(s).get(ROUTE_IDS.beta.bookmark), null);
  assert.equal(await svc.bookmarks.forScope(s).remove(ROUTE_IDS.beta.bookmark), false);
  await code(recorders.remove('b1000001'));
  assert.equal(await count(`select count(*)::int n from app.recorders where public_id = 'b1000001'`), 1);
  assert.equal(await count(`select count(*)::int n from app.bookmarks where id = $1`, [ROUTE_IDS.beta.bookmark]), 1);
});

test('staff out of scope: support (Acme only) and padmin (SecureCo and customers) never reach Solo or MoreYeahs', async () => {
  const support = await staff('support');
  const supportOrgs = (await svc.platformOrgs.list(support)).items.map((o) => o.id);
  assert.deepEqual(supportOrgs, [org('acme')]);
  for (const k of ['beta', 'solo', 'moreyeahs']) assert.equal(await code(svc.platformOrgs.get(support, org(k))), 'NOT_FOUND', k);
  assert.equal(await code(svc.sessions.start(support, { orgId: org('solo'), mode: 'enter', reason: 'trying another org' })), 'NOT_FOUND');
  const padmin = await staff('padmin');
  const padminOrgs = new Set((await svc.platformOrgs.list(padmin)).items.map((o) => o.id));
  assert.deepEqual([...padminOrgs].sort(), [org('secureco'), org('acme'), org('beta')].sort());
  const live = await svc.sessions.list(support, {});
  assert.deepEqual([...new Set(live.items.map((s) => s.orgId))], [org('acme')], 'support sees Acme\'s sessions only');
});

test('integrator: sec-owner sees and enters its customers only, never Solo', async () => {
  const sec = await actor('sec-owner', 'secureco');
  const kids = (await svc.integrators.listChildren(sec)).map((k) => k.org.id).sort();
  assert.deepEqual(kids, [org('acme'), org('beta')].sort());
  const fleet = await svc.fleet.fleet(sec).catch((err) => ({ refused: err.code }));
  assert.ok(!JSON.stringify(fleet).includes(org('solo')));
  assert.equal(await code(svc.integrators.enterChild({ ...sec, principal: { ...sec.principal, sessionId: undefined } },
    { orgId: org('solo'), reason: 'not my customer at all' })), 'NOT_FOUND');
  const acmeOwner = await actor('acme-owner', 'acme');
  assert.notEqual(await code(svc.integrators.listChildren(acmeOwner)), 'OK', 'a customer has no customers');
});
