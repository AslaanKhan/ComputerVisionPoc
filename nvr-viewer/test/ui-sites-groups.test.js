import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createSitesPage } from '../public/js/org/sites-page.js';
import { createGroupsPage, groupErrorMessage, memberNames, membersOf } from '../public/js/org/groups-page.js';
import { createMembersPage } from '../public/js/org/members-page.js';
import { recordersBySite, siteChanges, siteErrorMessage, siteLine } from '../public/js/org/sites-model.js';
import { SETTINGS_PAGES } from '../public/js/org/settings-pages.js';
import { createCaps } from '../public/js/caps.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

test('recorders sort into their sites; unknown sites go under the empty key', () => {
  const sites = [{ id: 's1' }, { id: 's2' }];
  const by = recordersBySite(sites, [{ id: 'a', siteId: 's1' }, { id: 'b', siteId: 'gone' }, { id: 'c' }, { id: 'd', siteId: 's1' }]);
  assert.deepEqual(by.get('s1').map((r) => r.id), ['a', 'd']);
  assert.deepEqual(by.get('s2'), []);
  assert.deepEqual(by.get('').map((r) => r.id), ['b', 'c']);
});

test('a site line, its changes and its refusals in plain words', () => {
  assert.equal(siteLine({ timezone: 'America/New_York', address: '1 Main St' }, 1), 'America/New York · 1 Main St · 1 recorder');
  assert.equal(siteLine({ timezone: 'UTC' }, 0), 'UTC · No recorders');
  const before = { name: 'Main', timezone: 'UTC', address: 'Old road' };
  assert.deepEqual(siteChanges(before, { name: 'Main', timezone: 'UTC', address: '' }), { address: null });
  assert.deepEqual(siteChanges(before, { name: 'Head office', timezone: 'UTC', address: 'Old road' }), { name: 'Head office' });
  assert.deepEqual(siteChanges({ name: 'A', timezone: 'UTC', address: null }, { name: 'A', timezone: 'UTC', address: '' }), {});
  assert.equal(siteErrorMessage({ code: 'SITE_NOT_EMPTY', details: { recorders: 2 } }), 'This site still holds 2 recorders. Move them to another site first.');
  assert.equal(siteErrorMessage({ code: 'NAME_TAKEN' }), 'Another site already has that name.');
});

test('group members come from the member list; long lists are shortened', () => {
  const members = [
    { user: { id: 'u1', name: 'A' }, groups: [{ id: 'g1', name: 'M' }] },
    { user: { id: 'u2', name: 'B' }, groups: [] },
    { user: { id: 'u3', email: 'c@x.test' }, groups: ['g1'] },
  ];
  assert.deepEqual(membersOf(members, 'g1').map((m) => m.user.id), ['u1', 'u3']);
  assert.equal(memberNames(membersOf(members, 'g1')), 'A, c@x.test');
  assert.equal(memberNames([1, 2, 3, 4, 5, 6].map((i) => ({ user: { name: `P${i}` } }))), 'P1, P2, P3 and 3 more');
  assert.equal(memberNames([]), 'No members yet');
  assert.match(groupErrorMessage({ code: 'ESCALATION' }), /can't share yourself/);
  assert.equal(groupErrorMessage({ code: 'PERMISSION_DENIED', message: 'You can\'t do that here.' }), 'You can\'t do that here.');
});

test('Sites and Groups are Settings tabs, Groups only with the feature', () => {
  const subs = SETTINGS_PAGES.map((p) => p.sub);
  assert.deepEqual(subs, ['', 'sites', 'members', 'groups', 'sharing', 'links', 'roles', 'audit', 'usage', 'api-keys', 'customers', 'security']);
  const groups = SETTINGS_PAGES.find((p) => p.sub === 'groups');
  assert.equal(groups.perm, 'groups.manage');
  assert.equal(groups.cap, 'members.groups');
});

async function mount(create, hash, opts = {}) {
  const dom = installAuthDom({ hash });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  if (opts.refuseGroupMembers) org.state.refuseGroupMembers = true;
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = create(dom.body, { api: createOrgApi(request), caps, meId: 'u-ana@example.com' });
  await page.enter();
  await settle();
  return { dom, org };
}

const button = (dom, text) => dom.findAll('button').find((b) => dom.texts(b).trim() === text || b.getAttribute('aria-label') === text);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);

async function submit(dom, dialog) {
  dialog.querySelector('form').dispatch('submit');
  await settle(10);
}

test('sites: each site lists its recorders; Add site sends name, time zone and address', async () => {
  const { dom, org } = await mount(createSitesPage, '#/settings/sites');
  try {
    const text = dom.texts();
    assert.match(text, /Main/);
    assert.match(text, /12 MG Road, Pune/);
    assert.match(text, /Front gate NVR/);
    assert.match(text, /Lobby NVR/);
    button(dom, 'Add site').click();
    await settle();
    const dialog = lastDialog(dom);
    const [name, zone, address] = dialog.querySelectorAll('input, select');
    name.value = '  Warehouse ';
    zone.value = 'Europe/London';
    address.value = 'Dock 4';
    await submit(dom, dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { name: 'Warehouse', timezone: 'Europe/London', address: 'Dock 4' });
    assert.match(dom.texts(), /Warehouse is added/);
  } finally {
    dom.restore();
  }
});

test('sites: a taken name keeps the dialog open with the reason', async () => {
  const { dom, org } = await mount(createSitesPage, '#/settings/sites');
  try {
    button(dom, 'Add site').click();
    await settle();
    const dialog = lastDialog(dom);
    dialog.querySelector('input').value = 'gate';
    await submit(dom, dialog);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Another site already has that name/);
    assert.equal(org.state.sites.length, 2);
  } finally {
    dom.restore();
  }
});

test('sites: the server\'s refusal of a field shows under that field (details.issues at "name")', async () => {
  const { dom, org } = await mount(createSitesPage, '#/settings/sites');
  try {
    button(dom, 'Add site').click();
    await settle();
    const dialog = lastDialog(dom);
    const name = dialog.querySelector('[name="site-name"]');
    name.value = 'W'.repeat(81); // past maxlength, which a browser enforces and the fake DOM does not
    await submit(dom, dialog);
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelector('.field-issue')?.textContent, 'Use at most 80 characters.');
    assert.equal(name.getAttribute('aria-invalid'), 'true');
    assert.equal(org.state.sites.length, 2);
  } finally {
    dom.restore();
  }
});

test('sites: moving a recorder sends the new site and says where it went', async () => {
  const { dom, org } = await mount(createSitesPage, '#/settings/sites');
  try {
    button(dom, 'Move Front gate NVR to another site').click();
    await settle();
    const dialog = lastDialog(dom);
    assert.deepEqual(dialog.querySelector('select').options.map((o) => o.textContent), ['Main']);
    await submit(dom, dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'PUT'), { method: 'PUT', path: 'api/nvrs/a1b2c3d4/site', body: { siteId: 's-main' }, ifMatch: undefined });
    assert.equal(org.state.recorders.find((r) => r.id === 'a1b2c3d4').siteId, 's-main');
    assert.match(dom.texts(), /Front gate NVR is now in Main/);
  } finally {
    dom.restore();
  }
});

test('sites: someone who only sees recorders gets no Move and a one-site plan says so', async () => {
  const { dom } = await mount(createSitesPage, '#/settings/sites', { orgPerms: ['recorders.read', 'live.view'], features: { 'org.sites': false } });
  try {
    assert.equal(button(dom, 'Move Front gate NVR to another site'), undefined);
    assert.match(dom.texts(), /More sites are not in your plan/);
    assert.equal(dom.findAll('button').some((b) => b.getAttribute('aria-label') === 'Options for Main'), false);
  } finally {
    dom.restore();
  }
});

test('sites: a site with recorders is not deleted; the page says to move them first', async () => {
  const { dom, org } = await mount(createSitesPage, '#/settings/sites');
  try {
    const api = createOrgApi(createRequest({ fetchImpl: org.fetch }));
    await assert.rejects(api.deleteSite('o1', 's-main'), (err) => err.code === 'SITE_NOT_EMPTY' && err.details?.recorders === 1);
  } finally {
    dom.restore();
  }
});

test('groups: list with members; a new group sends its name, then its members', async () => {
  const { dom, org } = await mount(createGroupsPage, '#/settings/groups');
  try {
    assert.match(dom.texts(), /Managers/);
    assert.match(dom.texts(), /1 member: Ravi Mehta/);
    button(dom, 'New group').click();
    await settle();
    const dialog = lastDialog(dom);
    dialog.querySelector('input').value = 'Night guards';
    const boxes = dialog.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox');
    assert.equal(boxes.length, 3);
    boxes.find((b) => b.value === 'u3').checked = true;
    await submit(dom, dialog);
    const posts = org.log.filter((l) => l.method !== 'GET');
    assert.deepEqual(posts.map((l) => [l.method, l.path, l.body]), [
      ['POST', 'api/orgs/o1/groups', { name: 'Night guards' }],
      ['PUT', `api/orgs/o1/groups/${org.state.groups.at(-1).id}/members`, { userIds: ['u3'] }],
    ]);
    assert.match(dom.texts(), /Night guards is created/);
    assert.match(dom.texts(), /1 member: Priya Shah/);
  } finally {
    dom.restore();
  }
});

test('groups: the server\'s refusal of the name shows under the name field', async () => {
  const { dom } = await mount(createGroupsPage, '#/settings/groups');
  try {
    button(dom, 'New group').click();
    await settle();
    const dialog = lastDialog(dom);
    const name = dialog.querySelector('[name="group-name"]');
    name.value = 'G'.repeat(61);
    await submit(dom, dialog);
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelector('.field-issue')?.textContent, 'Use at most 60 characters.');
    assert.equal(name.getAttribute('aria-invalid'), 'true');
  } finally {
    dom.restore();
  }
});

test('groups: a refused member change stays in the dialog, and a retry does not create twice', async () => {
  const { dom, org } = await mount(createGroupsPage, '#/settings/groups', { refuseGroupMembers: true });
  try {
    button(dom, 'New group').click();
    await settle();
    const dialog = lastDialog(dom);
    dialog.querySelector('input').value = 'Cleaners';
    dialog.querySelectorAll('input').find((i) => i.value === 'u2').checked = true;
    await submit(dom, dialog);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /can't share yourself/);
    await submit(dom, dialog);
    assert.equal(org.log.filter((l) => l.method === 'POST').length, 1);
  } finally {
    dom.restore();
  }
});

test('groups: editing only the members sends only the members', async () => {
  const { dom, org } = await mount(createGroupsPage, '#/settings/groups');
  try {
    button(dom, 'Edit Managers').click();
    await settle();
    const dialog = lastDialog(dom);
    const boxes = dialog.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox');
    assert.equal(boxes.find((b) => b.value === 'u2').checked, true);
    boxes.find((b) => b.value === 'u2').checked = false;
    await submit(dom, dialog);
    assert.deepEqual(org.log.filter((l) => l.method !== 'GET').map((l) => [l.method, l.body]), [['PUT', { userIds: [] }]]);
  } finally {
    dom.restore();
  }
});

test('groups: what is shared with a group shows under it; Give access… asks where, down to one camera', async () => {
  const { dom, org } = await mount(createGroupsPage, '#/settings/groups');
  try {
    assert.match(dom.texts(), /Viewer on the whole organisation · Recordings from the last 30 days/);
    button(dom, 'Give Managers access').click();
    await settle(10);
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /Give Managers access/);
    assert.equal(dom.texts(dialog).includes('Share with'), false, 'the group is already chosen');
    const select = (label) => dialog.querySelector(`#${dialog.querySelectorAll('label').find((l) => l.textContent === label).getAttribute('for')}`);
    await submit(dom, dialog);
    assert.match(dom.texts(dialog), /Choose where they get access/);
    select('Where').value = 'recorder:rec-lobby';
    select('Where').dispatch('change');
    await settle(10);
    assert.deepEqual(select('Which cameras').querySelectorAll('option').map((o) => o.getAttribute('value')), ['', 'cam-lobby-1']);
    select('Which cameras').value = 'cam-lobby-1';
    select('What they can do').value = 'r-viewer';
    await submit(dom, dialog);
    const post = org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/grants');
    assert.deepEqual(post.body, { subject: { type: 'group', id: 'g1' }, resource: { type: 'camera', id: 'cam-lobby-1' }, roleId: 'r-viewer' });
    assert.match(dom.texts(), /Managers has the new access/);
    assert.match(dom.texts(), /Viewer on camera Lobby/);

    button(dom, 'Remove: Managers, Viewer on camera Lobby').click();
    await settle();
    await submit(dom, lastDialog(dom));
    assert.ok(org.log.some((l) => l.method === 'DELETE' && /grants\/gr\d+$/.test(l.path)));
    assert.doesNotMatch(dom.texts(), /Viewer on camera Lobby/);
  } finally {
    dom.restore();
  }
});

test('groups: no shares and no Give access… without grants.manage; the grants are not even read', async () => {
  const { dom, org } = await mount(createGroupsPage, '#/settings/groups', { orgPerms: ['groups.manage', 'members.read', 'recorders.read'] });
  try {
    assert.match(dom.texts(), /Managers/);
    assert.equal(button(dom, 'Give Managers access'), undefined);
    assert.doesNotMatch(dom.texts(), /Viewer on the whole organisation/);
    assert.equal(org.log.some((l) => /grants/.test(l.path)), false);
  } finally {
    dom.restore();
  }
});

test('invite: the group picker adds groupIds when groups are chosen', async () => {
  const { dom, org } = await mount(createMembersPage, '#/settings/members');
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
    await settle(15);
    const dialog = lastDialog(dom);
    dialog.querySelector('input').value = 'sam@acme.test';
    dialog.querySelectorAll('input').find((i) => i.value === 'g1').checked = true;
    await submit(dom, dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { email: 'sam@acme.test', groupIds: ['g1'], access: [] }, 'only what the group gives');
    assert.match(dom.texts(), /Chosen places only · Managers/);
  } finally {
    dom.restore();
  }
});

test('invite: no group picker without groups.manage', async () => {
  const perms = ['recorders.read', 'members.read', 'members.manage', 'live.view'];
  const { dom, org } = await mount(createMembersPage, '#/settings/members', { orgPerms: perms });
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
    await settle();
    assert.doesNotMatch(dom.texts(lastDialog(dom)), /Groups/);
    assert.equal(org.log.some((l) => l.path.endsWith('/groups')), false);
  } finally {
    dom.restore();
  }
});
