// The whole life of an organisation and its people, step by step, over HTTP on the server as it really runs
// (Postgres stack, real sign-in, real rights). Each part has its own tests; this one walks the way people do, so
// that what one step leaves behind is seen by the next. The steps depend on each other and run in order.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openLeakApp, PASSWORD as FIXTURE_PASSWORD } from './helpers/leak-app.js';

const PASSWORD = 'a quiet harbour at dawn 17';
const NEW_PASSWORD = 'three green lanterns on a wall 9';
const SITE = Object.freeze({ timezone: 'Asia/Kolkata' });
let app; let staff; let staffCode; let owner; let guard; let north; let south; let guardId; let ownerId; let roles; let sites;

/** The call's data; anything but the expected status fails with the server's answer. */
async function ok(answer, status = 200) {
  const got = await answer;
  assert.equal(got.status, status, got.text);
  return got.body?.data ?? null;
}
const refused = async (answer, status, code) => {
  const got = await answer;
  assert.equal(got.status, status, got.text);
  if (code) assert.equal(got.body.code, code, got.text);
};
const me = (call) => ok(call('GET', '/api/me'));
const orgNames = async (call) => (await me(call)).orgs.map((o) => o.name).sort();
const activeOrg = async (call) => (await me(call)).capabilities?.org.id ?? null;
const signIn = (call, email, password) => call('POST', '/api/auth/sign-in', { email, password });
const tokenOf = (link) => { const t = /invite\?token=([\w-]+)/.exec(link)?.[1]; assert.ok(t, `an invitation link: ${link}`); return t; };
const inviteTo = async (call, orgId, body) => tokenOf((await ok(call('POST', `/api/orgs/${orgId}/invitations`, body), 201)).link);
const newAccount = async (token, displayName, password) => {
  const call = app.client();
  await ok(call('POST', `/api/invitations/${token}/accept`, { displayName, password }));
  return call;
};
const makeOrg = async (name, slug, ownerEmail) => {
  const made = await ok(staff('POST', '/api/platform/orgs', { name, slug, kind: 'business', plan: 'business', ownerEmail }), 201);
  return { org: made.org, token: tokenOf(made.invitation.link) };
};
const listed = async () => new Map((await ok(staff('GET', '/api/platform/orgs?limit=100'))).items.map((o) => [o.id, o]));
const memberNames = async (call, orgId) => (await ok(call('GET', `/api/orgs/${orgId}/members`))).map((m) => m.user.email).sort();
const deleteOrg = (org) => staff('DELETE', `/api/platform/orgs/${org.id}`, { confirmSlug: org.slug, reason: 'Contract ended' });

before(async () => {
  app = await openLeakApp();
  ({ call: staff, code: staffCode } = await app.staffSignIn('super'));
  // A sensitive action (delete, enter) asks for the password and a code again.
  await ok(staff('POST', '/api/auth/step-up', { password: FIXTURE_PASSWORD, code: await staffCode() }));
});
after(() => app?.close());

test('1. staff create an organisation; it is in the list, and its owner joins with the link', async () => {
  const made = await makeOrg('North Shops', 'north-shops', 'olive@north.test');
  north = made.org;
  assert.equal((await listed()).get(north.id)?.status, 'active');
  await refused(staff('POST', '/api/platform/orgs', { name: 'Again', slug: 'north-shops', kind: 'business', plan: 'business', ownerEmail: 'x@north.test' }), 409);
  const shown = await ok(app.client()('GET', `/api/invitations/${made.token}`));
  assert.equal(shown.accountExists, false);
  owner = await newAccount(made.token, 'Olive', PASSWORD);
  const doc = await me(owner);
  ownerId = doc.user.id;
  assert.deepEqual(doc.orgs.map((o) => [o.name, o.role]), [['North Shops', 'Owner']]);
  await refused(app.client()('POST', `/api/invitations/${made.token}/accept`, { displayName: 'Twice', password: PASSWORD }), 404);
});

test('2. the owner adds, renames and removes a site', async () => {
  const path = `/api/orgs/${north.id}/sites`;
  const shop = await ok(owner('POST', path, { name: 'Shop', ...SITE }), 201);
  const store = await ok(owner('POST', path, { name: 'Store', ...SITE }), 201);
  const spare = await ok(owner('POST', path, { name: 'Spare', ...SITE }), 201);
  await refused(owner('POST', path, { name: 'Shop', ...SITE }), 409, 'NAME_TAKEN');
  await ok(owner('PATCH', `${path}/${store.id}`, { name: 'Warehouse' }));
  await ok(owner('DELETE', `${path}/${spare.id}`), 204);
  const names = (await ok(owner('GET', path))).map((s) => s.name);
  assert.ok(names.includes('Shop') && names.includes('Warehouse') && !names.includes('Spare'), names.join());
  sites = { shop: shop.id, store: store.id };
});

test('3. the owner makes a role, changes it and removes it', async () => {
  const path = `/api/orgs/${north.id}/roles`;
  const list = await ok(owner('GET', path));
  roles = Object.fromEntries(list.filter((r) => r.key).map((r) => [r.key, r.id]));
  assert.ok(roles.owner && roles.admin && roles.viewer);
  const made = await ok(owner('POST', path, { name: 'Night guard', permissions: ['live.view'] }), 201);
  await ok(owner('PATCH', `${path}/${made.id}`, { name: 'Day guard' }));
  assert.ok((await ok(owner('GET', path))).some((r) => r.name === 'Day guard'));
  await ok(owner('DELETE', `${path}/${made.id}`), 204);
  assert.ok(!(await ok(owner('GET', path))).some((r) => r.id === made.id));
});

test('4. an invitation can be taken back, and sent again: only the newest link works', async () => {
  const path = `/api/orgs/${north.id}/invitations`;
  const first = await ok(owner('POST', path, { email: 'typo@north.test', roleId: roles.viewer }), 201);
  assert.equal((await ok(owner('GET', path))).length, 1);
  const again = await ok(owner('POST', `${path}/${first.id}/resend`, {}));
  await refused(app.client()('GET', `/api/invitations/${tokenOf(first.link)}`), 404);
  await ok(app.client()('GET', `/api/invitations/${tokenOf(again.link)}`));
  await ok(owner('DELETE', `${path}/${first.id}`), 204);
  await refused(app.client()('GET', `/api/invitations/${tokenOf(again.link)}`), 404);
  assert.deepEqual(await ok(owner('GET', path)), []);
});

test('5. a member invited for one site sees that site only, and cannot manage people', async () => {
  const token = await inviteTo(owner, north.id, { email: 'gus@north.test', access: [{ resource: { type: 'site', id: sites.shop }, roleId: roles.viewer }] });
  guard = await newAccount(token, 'Gus', PASSWORD);
  guardId = (await me(guard)).user.id;
  assert.deepEqual(await memberNames(owner, north.id), ['gus@north.test', 'olive@north.test']);
  assert.deepEqual((await ok(guard('GET', `/api/orgs/${north.id}/sites`))).map((s) => s.name), ['Shop']);
  await refused(guard('POST', `/api/orgs/${north.id}/invitations`, { email: 'z@north.test', roleId: roles.viewer }), 403);
  await refused(guard('DELETE', `/api/orgs/${north.id}/members/${ownerId}`), 403);
});

test('6. more access, a higher role and back: each change is felt at once', async () => {
  const member = `/api/orgs/${north.id}/members/${guardId}`;
  await ok(owner('PATCH', member, { roleId: roles.admin }));
  assert.equal((await ok(guard('GET', `/api/orgs/${north.id}/sites`))).length >= 2, true);
  assert.equal((await me(guard)).orgs[0].role, 'Admin');
  await ok(guard('GET', `/api/orgs/${north.id}/invitations`));
  await ok(owner('PATCH', member, { roleId: roles.viewer }));
  await refused(guard('GET', `/api/orgs/${north.id}/invitations`), 403);
});

test('7. suspended: nothing works; let back in: it does', async () => {
  const member = `/api/orgs/${north.id}/members/${guardId}`;
  await ok(owner('PATCH', member, { status: 'suspended' }));
  assert.equal(await activeOrg(guard), null);
  assert.deepEqual((await me(guard)).closedOrg, { name: 'North Shops', why: 'member_suspended' });
  assert.deepEqual((await guard('GET', `/api/orgs/${north.id}/sites`)).body.data ?? [], []);
  await refused(guard('GET', `/api/orgs/${north.id}/members`), 404);
  await ok(owner('PATCH', member, { status: 'active' }));
  assert.equal(await activeOrg(guard), north.id, 'without signing in again');
});

test('8. the last owner can neither leave, be removed nor step down', async () => {
  const self = `/api/orgs/${north.id}/members/${ownerId}`;
  for (const call of [owner('DELETE', self), owner('PATCH', self, { roleId: roles.viewer }), owner('PATCH', self, { status: 'suspended' })]) {
    const got = await call;
    assert.ok(got.status >= 400 && got.status < 500, got.text);
  }
  assert.ok((await memberNames(owner, north.id)).includes('olive@north.test'));
});

test('9. removed from their only organisation: signed out, and the address can be invited again as new', async () => {
  await ok(owner('DELETE', `/api/orgs/${north.id}/members/${guardId}`), 204);
  assert.deepEqual(await memberNames(owner, north.id), ['olive@north.test']);
  await refused(guard('GET', '/api/me'), 401);
  await refused(signIn(app.client(), 'gus@north.test', PASSWORD), 401, 'INVALID_CREDENTIALS');
  const token = await inviteTo(owner, north.id, { email: 'gus@north.test', roleId: roles.viewer });
  assert.equal((await ok(app.client()('GET', `/api/invitations/${token}`))).accountExists, false);
  guard = await newAccount(token, 'Gus again', NEW_PASSWORD);
  assert.equal(await activeOrg(guard), north.id);
  await refused(signIn(app.client(), 'gus@north.test', PASSWORD), 401);
  await ok(signIn(app.client(), 'gus@north.test', NEW_PASSWORD));
});

test('10. in two organisations: switching, and removed from one keeps the other', async () => {
  const made = await makeOrg('South Shops', 'south-shops', 'gus@north.test');
  south = made.org;
  assert.equal((await ok(app.client()('GET', `/api/invitations/${made.token}`))).accountExists, true);
  await ok(guard('POST', `/api/invitations/${made.token}/accept`, {}));
  assert.deepEqual(await orgNames(guard), ['North Shops', 'South Shops']);
  await ok(guard('PUT', '/api/me/active-org', { orgId: north.id }));
  assert.equal(await activeOrg(guard), north.id);
  await ok(owner('DELETE', `/api/orgs/${north.id}/members/${guardId}`), 204);
  assert.equal(await activeOrg(guard), south.id, 'the page opens in the one they still have');
  assert.deepEqual(await orgNames(guard), ['South Shops']);
  await ok(signIn(app.client(), 'gus@north.test', NEW_PASSWORD));
});

test('11. leaving an organisation oneself', async () => {
  const token = await inviteTo(owner, north.id, { email: 'lena@north.test', roleId: roles.viewer });
  const lena = await newAccount(token, 'Lena', PASSWORD);
  await ok(lena('DELETE', `/api/orgs/${north.id}/members/${(await me(lena)).user.id}`), 204);
  assert.deepEqual(await memberNames(owner, north.id), ['olive@north.test']);
  await refused(signIn(app.client(), 'lena@north.test', PASSWORD), 401);
});

test('12. staff enter an organisation and leave it: they are back in their own, with everything working', async () => {
  const home = await activeOrg(staff);
  assert.ok(home);
  const session = await ok(staff('POST', '/api/platform/support-sessions', { orgId: north.id, mode: 'enter', reason: 'Helping with the setup' }), 201);
  assert.equal(await activeOrg(staff), north.id);
  await ok(staff('GET', `/api/orgs/${north.id}/sites`));
  const end = await staff('POST', `/api/platform/support-sessions/${session.id ?? session.session?.id}/end`, {});
  assert.ok(end.status < 300, end.text);
  assert.equal(await activeOrg(staff), home, 'not an empty page');
  await ok(staff('GET', '/api/nvrs'));
  await ok(staff('GET', '/api/platform/orgs'));
});

test('13. a suspended organisation is closed to its people until it is active again', async () => {
  await ok(staff('PATCH', `/api/platform/orgs/${north.id}`, { status: 'suspended', reason: 'Payment overdue' }));
  assert.deepEqual((await me(owner)).closedOrg, { name: 'North Shops', why: 'suspended' });
  assert.notEqual((await owner('GET', `/api/orgs/${north.id}/members`)).status, 200);
  await ok(staff('PATCH', `/api/platform/orgs/${north.id}`, { status: 'active', reason: 'Paid' }));
  assert.equal((await memberNames(owner, north.id)).length, 1);
});

test('14. a deleted organisation: marked so in the staff list, gone from its people\'s, and restored whole', async () => {
  await ok(guard('POST', `/api/invitations/${await inviteTo(owner, north.id, { email: 'gus@north.test', roleId: roles.viewer })}/accept`, {}));
  await ok(guard('PUT', '/api/me/active-org', { orgId: north.id }));
  await refused(staff('DELETE', `/api/platform/orgs/${north.id}`, { confirmSlug: 'wrong', reason: 'Contract ended' }), 400);
  await ok(deleteOrg(north));
  const row = (await listed()).get(north.id);
  assert.equal(row.status, 'pending_deletion');
  assert.ok(Date.parse(row.deletionDueAt) > Date.now() + 29 * 86400e3);
  assert.deepEqual(await orgNames(guard), ['South Shops'], 'no longer offered in the switcher');
  assert.equal(await activeOrg(guard), south.id);
  assert.equal(await activeOrg(owner), null);
  assert.deepEqual((await me(owner)).closedOrg, { name: 'North Shops', why: 'pending_deletion' }, 'the page says why');
  assert.notEqual((await owner('GET', `/api/orgs/${north.id}/members`)).status, 200);
  await refused(deleteOrg(north), 409, 'ALREADY_PENDING');

  await ok(staff('POST', `/api/platform/orgs/${north.id}/restore`, { reason: 'Deleted by mistake' }));
  assert.equal((await listed()).get(north.id).status, 'active');
  assert.equal(await activeOrg(owner), north.id);
  assert.deepEqual(await memberNames(owner, north.id), ['gus@north.test', 'olive@north.test']);
});

test('15. after the 30 days it is erased; who belonged nowhere else is closed, the others stay', async () => {
  await ok(deleteOrg(north));
  await app.stack.jobs.runAll();
  assert.ok((await listed()).has(north.id), 'not before its day');
  await app.t.admin.query("update app.orgs set deletion_due_at = now() - interval '1 minute' where id = $1", [north.id]);
  await app.stack.jobs.runAll();
  assert.equal((await listed()).has(north.id), false);
  await refused(staff('GET', `/api/platform/orgs/${north.id}`), 404);
  await app.t.admin.query("update app.users set created_at = now() - interval '2 hours' where id = any($1)", [[ownerId, guardId]]);
  await app.stack.jobs.runAll();
  await refused(signIn(app.client(), 'olive@north.test', PASSWORD), 401);
  await ok(signIn(app.client(), 'gus@north.test', NEW_PASSWORD));
  assert.deepEqual(await orgNames(guard), ['South Shops']);
});

test('16. the name and the people can be used again for a new organisation', async () => {
  const made = await makeOrg('North Shops', 'north-shops', 'olive@north.test');
  assert.notEqual(made.org.id, north.id);
  const back = await newAccount(made.token, 'Olive', NEW_PASSWORD);
  assert.equal(await activeOrg(back), made.org.id);
  assert.deepEqual(app.deviceCalls.filter((c) => !/^media\.(status|target)$|^service\./.test(c)), [], 'no device was asked');
});
