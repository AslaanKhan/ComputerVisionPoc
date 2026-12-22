// "Shared with me" in the org switcher (spec §12.9 "Needs server" item 11): PUT /api/me/active-org also takes
// an org that shares something with the person (a live grant to them, or to an org they are a member of). The
// session then acts in that org with the grant's rights only: the capability document lists the shared camera
// and nothing else, and every other route judges can() as before. An org with nothing live for them is 404.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp } from './helpers/leak-app.js';

const LIMIT = { timeout: 60_000 };
let app;
let ids;
/** acme-viewer's grant on Beta's B1 camera 1 (the fixture's), ending at `sql`. */
const grantEnd = (sql) => app.t.admin.query(`update app.grants set valid_until = ${sql}, revoked_at = null
  where org_id = $1 and subject_user_id = $2`, [ids.orgs.beta, ids.users['acme-viewer']]);

before(async () => {
  app = await openLeakApp();
  ids = app.world.ids;
});
after(async () => { await app?.close(); });

test('a person with a live grant switches into the sharing org and sees only what is shared', LIMIT, async () => {
  await grantEnd("now() + interval '1 hour'");
  const viewer = await app.signIn('acme-viewer');
  const switched = await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.beta });
  assert.equal(switched.status, 200, switched.text);
  const doc = switched.body.data.capabilities;
  assert.equal(doc.org.id, ids.orgs.beta);
  assert.equal(doc.org.name, 'Beta');
  assert.deepEqual(doc.visible.recorders, ['b1000001']);
  assert.deepEqual(Object.keys(doc.cameraPerms), ['b1000001:1']);
  assert.deepEqual(doc.orgPerms.filter((p) => p.startsWith('members') || p.startsWith('org.')), [], 'no org management');

  // Later requests act in Beta with the grant's rights only.
  const again = await viewer('GET', '/api/me/capabilities');
  assert.equal(again.body.data.org.id, ids.orgs.beta);
  assert.equal((await viewer('GET', '/api/orgs/' + ids.orgs.beta + '/members')).status >= 400, true);
  const recorders = await viewer('GET', '/api/nvrs');
  assert.equal(recorders.status, 200, recorders.text);
  assert.ok(!recorders.text.includes('a1000001'), 'nothing of Acme while acting in Beta');

  // And back to their own org.
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.acme })).status, 200);
});

test('no live grant, no switch: an ended or withdrawn grant, or an org that shares nothing, is not found', LIMIT, async () => {
  const viewer = await app.signIn('acme-viewer');
  await grantEnd("now() - interval '1 minute'");
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.beta })).status, 404);
  await grantEnd("now() + interval '1 hour'");
  await app.t.admin.query('update app.grants set revoked_at = now() where org_id = $1 and subject_user_id = $2',
    [ids.orgs.beta, ids.users['acme-viewer']]);
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.beta })).status, 404);
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.solo })).status, 404);
  const asked = await viewer('GET', `/api/me/capabilities?org=${ids.orgs.solo}`);
  assert.equal(asked.status, 404);
});

test('the capability document of a sharing org needs a grant that holds now (review fix)', LIMIT, async () => {
  const viewer = await app.signIn('acme-viewer');
  await grantEnd("now() + interval '1 hour'");
  assert.equal((await viewer('GET', `/api/me/capabilities?org=${ids.orgs.beta}`)).status, 200, 'a live grant');
  await grantEnd("now() - interval '40 days'");
  const ended = await viewer('GET', `/api/me/capabilities?org=${ids.orgs.beta}`);
  assert.equal(ended.status, 404, 'a long-ended grant tells nothing about the org (name, plan, switches)');
  await grantEnd("now() - interval '1 minute'");
  assert.equal((await viewer('GET', `/api/me/capabilities?org=${ids.orgs.beta}`)).status, 404, 'just ended');
});

test('switched in, then the grant is withdrawn: the current org\'s document is gone too', LIMIT, async () => {
  const viewer = await app.signIn('acme-viewer');
  await grantEnd("now() + interval '1 hour'");
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.beta })).status, 200);
  await app.t.admin.query('update app.grants set revoked_at = now() where org_id = $1 and subject_user_id = $2',
    [ids.orgs.beta, ids.users['acme-viewer']]);
  const after = await viewer('GET', '/api/me/capabilities');
  assert.equal(after.status, 404, after.text);
  assert.equal((await viewer('PUT', '/api/me/active-org', { orgId: ids.orgs.acme })).status, 200, 'back home still works');
});
