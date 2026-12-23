import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createMembersPage } from '../public/js/org/members-page.js';
import {
  assignableRoles, invitationMessage, lastActiveText, resetLinkMessage, roleInUseMessage,
} from '../public/js/org/members-model.js';
import { planName, switcherItems } from '../public/js/org/org-switcher.js';
import { enterCustomerDialog, readCustomerEnter } from '../public/js/org/customer-enter.js';
import { settingsPageOf } from '../public/js/org/settings-pages.js';
import { createCaps } from '../public/js/caps.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer, PERMISSIONS } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const ROLES = [
  { id: 'r-owner', key: 'owner', name: 'Owner', permissions: ['live.view', 'org.owner', 'members.manage'] },
  { id: 'r-admin', key: 'admin', name: 'Admin', permissions: ['live.view', 'members.manage'] },
  { id: 'r-viewer', key: 'viewer', name: 'Viewer', permissions: ['live.view'] },
];

test('roles offered are never above one\'s own; Owner only by an Owner', () => {
  assert.deepEqual(assignableRoles(ROLES, ['live.view', 'members.manage']).map((r) => r.id), ['r-admin', 'r-viewer']);
  assert.deepEqual(assignableRoles(ROLES, ['live.view']).map((r) => r.id), ['r-viewer']);
  assert.deepEqual(assignableRoles(ROLES, ['live.view', 'members.manage', 'org.owner']).map((r) => r.id), ['r-owner', 'r-admin', 'r-viewer']);
  assert.equal(assignableRoles(ROLES, null).length, 3);
});

test('permissions that do nothing in this org do not stop a role being given (as the server decides)', () => {
  // Arrange: the Owner role carries talk.use, which the plan leaves out, and lab.use, which is not offered here.
  const roles = [{ id: 'r-owner', key: 'owner', name: 'Owner', permissions: ['live.view', 'org.owner', 'talk.use', 'lab.use'] }];
  const catalogue = [{ key: 'live.view', entitled: true }, { key: 'org.owner', entitled: true }, { key: 'talk.use', entitled: false }];

  // Act and assert
  assert.deepEqual(assignableRoles(roles, ['live.view', 'org.owner'], catalogue).map((r) => r.id), ['r-owner']);
  assert.deepEqual(assignableRoles(roles, ['live.view', 'org.owner']), [], 'without the catalogue: every permission counts');
  assert.deepEqual(assignableRoles(roles, ['live.view'], catalogue), [], 'an entitled permission one lacks still counts');
});

test('last active in plain words', () => {
  const now = Date.parse('2026-12-22T12:00:00');
  assert.match(lastActiveText('2026-12-22T09:30:00', now), /^Today, /);
  assert.equal(lastActiveText(new Date(now - 86_400_000).toISOString(), now), 'Yesterday');
  assert.equal(lastActiveText(new Date(now - 5 * 86_400_000).toISOString(), now), '5 days ago');
  assert.equal(lastActiveText(null, now), 'Never');
});

test('an invitation that could not be emailed says so, and the link is there to copy', () => {
  assert.match(invitationMessage({ email: 'a@b.test', emailed: false, link: 'x' }), /couldn't email a@b\.test.*Copy this link/);
  assert.equal(invitationMessage({ email: 'a@b.test', emailed: true }), 'We\'ve emailed an invitation to a@b.test.');
  assert.match(invitationMessage({ email: 'a@b.test', emailed: true }, true), /sent the invitation again/);
  assert.match(resetLinkMessage({ link: 'x' }, 'Ravi'), /Send this link to Ravi yourself/);
  assert.equal(roleInUseMessage({ members: 3, grants: 1 }), 'This role is still given to 3 members, 1 share. Give them another role first.');
});

test('the switcher lists my orgs, then customers, then what is shared with me, once each', () => {
  const picked = [];
  const items = switcherItems({
    orgs: [{ id: 'o1', name: 'Acme', role: 'Owner' }, { id: 'o2', name: 'SecureCo', role: 'Admin', kind: 'integrator' }],
    activeId: 'o1',
    customers: { o2: [{ org: { id: 'o1', name: 'Acme' } }, { org: { id: 'o3', name: 'Beta Stores' } }] },
    shared: [{ org: { id: 'o3', name: 'Beta Stores' } }, { org: { id: 'o4', name: 'Gamma' } }],
    onPick: (id) => picked.push(id),
    onEnter: (integrator, customer) => picked.push(`enter ${integrator.id}/${customer.id}`),
  });
  assert.deepEqual(items.map((i) => i.heading ?? i.label), ['Your organisations', 'Acme', 'SecureCo', 'Customers of SecureCo', 'Beta Stores', 'Shared with me', 'Gamma']);
  assert.equal(items[1].checked, true);
  items[1].onSelect();
  items[4].onSelect();
  items[6].onSelect();
  assert.deepEqual(picked, ['enter o2/o3', 'o4'], 'a customer is opened through its integrator; the rest are switched to');
  assert.equal(items[4].reason, 'Opens read-only');
  assert.equal(planName('business'), 'Business');
});

test('opening a customer: a reason and a time limit, sent to the integrator\'s enter route, not active-org', async () => {
  assert.throws(() => readCustomerEnter('short', '60'), /at least 10 characters/);
  assert.deepEqual(readCustomerEnter('  Checking the camera clock ', '999'), { reason: 'Checking the camera clock', minutes: 60 });
  const dom = installAuthDom({ hash: '#/home' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth });
  const api = createOrgApi(createRequest({ fetchImpl: org.fetch }));
  try {
    const done = enterCustomerDialog({ api, parent: { id: 'o2', name: 'SecureCo' }, child: { id: 'o3', name: 'Beta Stores' } });
    await settle();
    const dialog = dom.findAll('dialog').at(-1);
    assert.match(dom.texts(dialog), /As SecureCo, you see Beta Stores read-only/);
    const reason = dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'enter-reason');
    reason.value = 'Too short';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /at least 10 characters/);
    reason.value = 'Customer asked us to check camera 3';
    dialog.querySelector('select').value = '30';
    dialog.querySelector('form').dispatch('submit');
    assert.equal((await done).id, 'ss-int');
    const posts = org.log.filter((l) => l.method !== 'GET');
    assert.deepEqual(posts.map((l) => [l.method, l.path]), [['POST', 'api/orgs/o2/children/o3/enter']]);
    assert.deepEqual(posts[0].body, { reason: 'Customer asked us to check camera 3', minutes: 30 });
    assert.equal(posts[0].org, 'o2', 'sent in the integrator\'s org, which need not be the active one');
  } finally {
    dom.restore();
  }
});

test('an integrator\'s customer routes name the integrator in X-Nvr-Org', async () => {
  const calls = [];
  const api = createOrgApi(async (method, url, body, opts) => { calls.push({ method, url, opts }); return []; });
  await api.children('o2');
  await api.enterChild('o2', 'o3', { reason: 'Customer asked us to check camera 3', minutes: 60 });
  assert.deepEqual(calls.map((c) => [c.method, c.url, c.opts?.headers?.['X-Nvr-Org']]), [
    ['GET', 'api/orgs/o2/children', 'o2'],
    ['POST', 'api/orgs/o2/children/o3/enter', 'o2'],
  ]);
});

test('settings addresses pick the page', () => {
  assert.equal(settingsPageOf('#/settings'), '');
  assert.equal(settingsPageOf('#/settings/members'), 'members');
  assert.equal(settingsPageOf('#/settings/nope'), '');
  assert.equal(settingsPageOf('#/live'), null);
});

async function mountMembers(opts = {}) {
  const dom = installAuthDom({ hash: '#/settings/members' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const root = dom.body.querySelector('#x') ?? dom.body;
  const page = createMembersPage(root, { api: createOrgApi(request), caps, meId: 'u-ana@example.com' });
  await page.enter();
  await settle();
  return { dom, org, page, root };
}

test('members: the table, with role selects limited to what I may give', async () => {
  const viewerPlus = ['recorders.read', 'live.view', 'live.hd', 'live.lowLatency', 'live.audio', 'playback.view', 'previews.view',
    'events.view', 'exports.read', 'bookmarks.read', 'views.read', 'alerts.view', 'members.read', 'members.manage'];
  const { dom } = await mountMembers({ orgPerms: viewerPlus });
  try {
    const text = dom.texts();
    assert.match(text, /Ravi Mehta/);
    assert.match(text, /new@acme\.test/); // waiting to join
    const selects = dom.findAll('select');
    // Only Priya (a Viewer) can be changed by someone who holds no more than a Viewer plus members.manage.
    assert.equal(selects.length, 1);
    assert.deepEqual(selects[0].options.map((o) => o.textContent), ['Viewer']);
  } finally {
    dom.restore();
  }
});

test('members: changing a role sends it and says so', async () => {
  const { dom, org } = await mountMembers();
  try {
    const select = dom.findAll('select').find((s) => s.getAttribute('aria-label') === 'Role of Priya Shah');
    select.value = 'r-admin';
    select.dispatch('change');
    await settle();
    assert.deepEqual(org.log.find((l) => l.method === 'PATCH').body, { roleId: 'r-admin' });
    assert.equal(org.state.members.find((m) => m.user.id === 'u3').role.name, 'Admin');
    assert.match(dom.texts(), /Priya Shah is now/);
  } finally {
    dom.restore();
  }
});

test('members: a viewer without members.manage sees no selects and no invitations', async () => {
  const { dom, org } = await mountMembers({ orgPerms: ['recorders.read', 'live.view', 'members.read'] });
  try {
    assert.equal(dom.findAll('select').length, 0);
    assert.doesNotMatch(dom.texts(), /Waiting to join/);
    assert.equal(org.log.some((l) => l.path.endsWith('/invitations')), false);
  } finally {
    dom.restore();
  }
});

// Without the plan's sharing, Invite is the plain role-and-groups form (the full screen: ui-access.test.js).
const PLAIN = { features: { 'sharing.grants': false } };

test('invite: sends email and role; without an email service the admin gets the link with Copy', async () => {
  const { dom, org } = await mountMembers(PLAIN);
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
    await settle();
    const dialog = dom.find('dialog');
    const email = dialog.querySelector('input');
    email.value = 'sam@acme.test';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'POST' && l.path.endsWith('/invitations')).body, { email: 'sam@acme.test', roleId: 'r-viewer' });
    const result = dom.findAll('dialog').at(-1);
    assert.match(dom.texts(result), /couldn't email sam@acme\.test/);
    assert.match(result.querySelector('input').value, /#\/invite\?token=/);
    assert.ok(result.querySelectorAll('button').some((b) => b.children.some((c) => c.textContent === 'Copy')));
  } finally {
    dom.restore();
  }
});

test('invite: an Owner is offered Owner and Admin, though the plan leaves some of their permissions out', async () => {
  const { dom } = await mountMembers({ ...PLAIN, orgPerms: [...PERMISSIONS.filter((p) => p.entitled).map((p) => p.key)] });
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
    await settle();
    const options = dom.find('dialog').querySelector('select').options.map((o) => o.textContent);
    assert.deepEqual(options, ['Owner', 'Admin', 'Viewer']);
  } finally {
    dom.restore();
  }
});

test('invite: a bad address keeps the dialog open with the reason', async () => {
  const { dom, org } = await mountMembers(PLAIN);
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
    await settle();
    const dialog = dom.find('dialog');
    dialog.querySelector('input').value = 'not-an-email';
    dialog.querySelector('form').dispatch('submit');
    await settle();
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Type the person's email address/);
    assert.equal(org.log.some((l) => l.method === 'POST'), false);
  } finally {
    dom.restore();
  }
});

test('the mock catalogue marks what the plan lacks', () => {
  assert.equal(PERMISSIONS.find((p) => p.key === 'talk.use').entitled, false);
  assert.equal(PERMISSIONS.find((p) => p.key === 'live.view').entitled, true);
});
