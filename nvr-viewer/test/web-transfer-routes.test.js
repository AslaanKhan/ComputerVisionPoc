// POST /api/nvrs/:id/transfer (src/web/transfer-routes.js) over HTTP, behind the real access layer and
// request contexts, with signed-in users on PGlite: the owner of an Integrator org who also administers the
// customer org moves a recorder there; a viewer is refused; a business-plan source is NOT_IN_PLAN. GET
// /api/nvrs/:id/transfer-targets lists that customer and its site for the owner, and refuses the viewer.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openIdentityApp, PASSWORD } from './helpers/identity-app.js';
import { roleId } from './helpers/tenancy-fixture.js';
import { seedOrg, seedSite, seedRecorder, seedMembership } from './helpers/db-seed.js';
import { createAudit } from '../src/audit/audit.js';
import { loadSnapshot } from '../src/policy/snapshot.js';
import { createRecorderTransfer } from '../src/repos/recorder-transfer.js';
import { createTransferTargets } from '../src/repos/recorder-transfer-targets.js';
import { transferRoutes } from '../src/web/transfer-routes.js';

let app; let source; let target; let targetSite; let ownerC; let viewerC;

/** The route as lane A will mount it. */
function routes({ t, orgKeys }) {
  const transfer = createRecorderTransfer({ sys: t.systemFor('src/repos/recorder-transfer.js'), orgKeys, audit: createAudit({ db: t.db }) });
  const sys = t.systemFor('src/policy/snapshot.js');
  const targets = createTransferTargets({ sys: t.systemFor('src/repos/recorder-transfer-targets.js') });
  return transferRoutes({ transfer, targets, targetSnapshot: async (input) => (await loadSnapshot(sys, input)).snapshot });
}

const signedIn = async (email) => {
  const c = app.client();
  const res = await c.call('POST', '/api/auth/sign-in', { email, password: PASSWORD });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return c;
};

before(async () => {
  app = await openIdentityApp({ extraRoutes: routes });
  const owner = await app.addUser('owner@home.test', { member: true });
  source = (await app.t.admin.query("select id from app.orgs where slug = 'home'")).rows[0].id;
  await app.t.admin.query("update app.orgs set plan_key = 'integrator', kind = 'integrator' where id = $1", [source]);
  const site = await seedSite(app.t.admin, source);
  await seedRecorder(app.t.admin, source, site, { publicId: 'aaaa0001' });
  await seedRecorder(app.t.admin, source, site, { publicId: 'aaaa0002' });
  target = await seedOrg(app.t.admin, { slug: 'customer', plan: 'business', parent: source }); // its customer
  targetSite = await seedSite(app.t.admin, target);
  await seedMembership(app.t.admin, target, owner, await roleId(app.t.admin, 'admin'));
  const viewer = await app.addUser('viewer@home.test');
  await seedMembership(app.t.admin, source, viewer, await roleId(app.t.admin, 'viewer'));
  ownerC = await signedIn('owner@home.test');
  viewerC = await signedIn('viewer@home.test');
});
after(() => app.close());

/** Acting in the source org (the owner belongs to both). */
const move = (c, id, body) => c.call('POST', `/api/nvrs/${id}/transfer`, body, { 'X-Nvr-Org': source });

test('the owner is offered the customer org and its site; a viewer is refused the list', async () => {
  // Act
  const res = await ownerC.call('GET', '/api/nvrs/aaaa0001/transfer-targets', undefined, { 'X-Nvr-Org': source });
  const viewer = await viewerC.call('GET', '/api/nvrs/aaaa0001/transfer-targets', undefined, { 'X-Nvr-Org': source });

  // Assert
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.inPlan, true);
  assert.deepEqual(res.body.data.items.map((i) => [i.org.id, i.org.slug, i.sites.map((s) => s.id)]), [[target, 'customer', [targetSite]]]);
  assert.equal(viewer.status, 403);
});

test('an owner who also administers the customer org moves the recorder there', async () => {
  // Act
  const res = await move(ownerC, 'aaaa0001', { toOrgId: target, toSiteId: targetSite });

  // Assert
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.data.toOrgId, target);
  const [row] = (await app.t.admin.query("select org_id, site_id from app.recorders where public_id = 'aaaa0001'")).rows;
  assert.deepEqual([row.org_id, row.site_id], [target, targetSite]);
});

test('a viewer may not; a bad body is 400; a recorder it cannot see is 404', async () => {
  assert.equal((await move(viewerC, 'aaaa0002', { toOrgId: target, toSiteId: targetSite })).status, 403);
  const bad = await move(ownerC, 'aaaa0002', { toOrgId: 'nope' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.code, 'VALIDATION');
  assert.equal((await move(ownerC, 'aaaa0001', { toOrgId: target, toSiteId: targetSite })).status, 404, 'now in the other org');
});

test('security check T-2: the customer org\'s require-2FA holds: not offered, and the move is 403 MFA_SETUP_REQUIRED', async () => {
  // Arrange: the owner signed in with a password alone; the customer org requires 2FA
  await app.t.admin.query(`update app.orgs set security = security || '{"require2fa": true}' where id = $1`, [target]);
  try {
    // Act
    const list = await ownerC.call('GET', '/api/nvrs/aaaa0002/transfer-targets', undefined, { 'X-Nvr-Org': source });
    const res = await move(ownerC, 'aaaa0002', { toOrgId: target, toSiteId: targetSite });

    // Assert
    assert.deepEqual(list.body.data.items, []);
    assert.equal(res.status, 403);
    assert.equal(res.body.code, 'MFA_SETUP_REQUIRED');
    assert.equal((await app.t.admin.query("select org_id from app.recorders where public_id = 'aaaa0002'")).rows[0].org_id, source);
  } finally {
    await app.t.admin.query(`update app.orgs set security = security - 'require2fa' where id = $1`, [target]);
  }
});

test('a source org whose plan has no recorder transfer is answered 403 NOT_IN_PLAN', async () => {
  await app.t.admin.query("update app.orgs set plan_key = 'business' where id = $1", [source]);
  const res = await move(ownerC, 'aaaa0002', { toOrgId: target, toSiteId: targetSite });
  assert.equal(res.status, 403);
  assert.equal(res.body.code, 'NOT_IN_PLAN');
  assert.equal(res.body.details.feature, 'integrator.transfer');
});
