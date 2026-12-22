// The org switcher's integrator customers (contract audit item 5): someone whose active org is not the
// integrator still lists and enters its customers, by naming the integrator in X-Nvr-Org (§9.1) on the
// integrator routes. The header is judged like any org: one the person does not reach is not found, and
// within it they need customers.manage.
//
// PGlite is one connection: entering a customer emails its Owners from inside the transaction, and the
// email is sealed with the platform org's key, which must not be loaded there for the first time (see
// src/crypto/org-keys.js). A password-reset email, composed before its transaction, loads it first.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp } from './helpers/leak-app.js';

let app;
let ids;
const orgHeader = (orgKey) => ({ 'X-Nvr-Org': ids.orgs[orgKey] });
const LIMIT = { timeout: 60_000 };

before(async () => {
  app = await openLeakApp();
  ids = app.world.ids;
  // Solo's owner also runs SecureCo (Owner there), and acme's viewer is SecureCo's viewer too.
  const role = async (key) => (await app.t.admin.query('select id from app.roles where org_id is null and key = $1', [key])).rows[0].id;
  await app.t.admin.query('insert into app.memberships (org_id, user_id, role_id) values ($1, $2, $3), ($1, $4, $5)',
    [ids.orgs.secureco, ids.users.solo, await role('owner'), ids.users['acme-viewer'], await role('viewer')]);
  const { rows: [u] } = await app.t.admin.query('select email::text as e from app.users where id = $1', [ids.users.solo]);
  const warm = await app.client()('POST', '/api/auth/forgot', { email: u.e });
  assert.ok(warm.status < 300, warm.text);
});
after(async () => { await app?.close(); });

test('an integrator Owner acting elsewhere lists and enters its customers with X-Nvr-Org', LIMIT, async () => {
  const solo = await app.signIn('solo');
  const children = `/api/orgs/${ids.orgs.secureco}/children`;
  const kids = await solo('GET', children, undefined, orgHeader('secureco'));
  assert.equal(kids.status, 200, kids.text);
  const names = kids.body.data.map((c) => c.org.id).sort();
  assert.deepEqual(names, [ids.orgs.acme, ids.orgs.beta].sort());
  // The path's org must be the request's org: with Solo in the header the request acts in Solo, which has no
  // customers (refused before the path is read), and nothing of SecureCo's comes back.
  const elsewhere = await solo('GET', children, undefined, orgHeader('solo'));
  assert.ok([403, 404].includes(elsewhere.status), elsewhere.text);
  assert.ok(!elsewhere.text.includes(ids.orgs.acme));
  const entered = await solo('POST', `${children}/${ids.orgs.acme}/enter`, { reason: 'switcher: help Acme' }, orgHeader('secureco'));
  assert.equal(entered.status, 201, entered.text);
  assert.equal(entered.body.data.session.orgId, ids.orgs.acme);
});

test('the header gives nothing more: an org out of reach is not found, and customers.manage is still needed', LIMIT, async () => {
  const owner = await app.signIn('acme-owner');
  assert.equal((await owner('GET', `/api/orgs/${ids.orgs.secureco}/children`, undefined, orgHeader('secureco'))).status, 404);
  const viewer = await app.signIn('acme-viewer');
  const refused = await viewer('GET', `/api/orgs/${ids.orgs.secureco}/children`, undefined, orgHeader('secureco'));
  assert.equal(refused.status, 403, refused.text);
  const solo = await app.signIn('solo');
  assert.equal((await solo('GET', `/api/orgs/${ids.orgs.beta}/children`, undefined, orgHeader('beta'))).status, 404);
});
