// "Invite and give access" and "See what they see", as a person uses them, against the org mock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { invitationIntro } from '../public/js/auth/invite-page.js';
import { createGroupsPage } from '../public/js/org/groups-page.js';
import { createMembersPage } from '../public/js/org/members-page.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { PERMISSIONS, createMockOrgServer } from './helpers/mock-org-server.js';
import { fill, installAuthDom, settle } from './helpers/auth-dom.js';

const EXTRA = ['guard', 'live_only', 'places_only'];

async function mount(create = createMembersPage, opts = {}, change = () => undefined) {
  const dom = installAuthDom({ hash: '#/settings/members' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, extraRoles: EXTRA, ...opts });
  change(org.state);
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  await create(dom.body, { api: createOrgApi(request), caps, meId: 'u-ana@example.com' }).enter();
  await settle();
  const button = (label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label);
  const menuItem = async (label, item) => {
    button(label).click();
    await settle();
    dom.findAll('button').find((b) => b.getAttribute('role') === 'menuitem' && dom.texts(b).includes(item)).click();
    await settle(15);
  };
  return { dom, org, button, menuItem, dialog: () => dom.findAll('dialog').at(-1) };
}

const box = (dialog, key) => dialog.querySelector(`[data-place="${key}"]`);
function tick(dialog, key, on = true) {
  const b = box(dialog, key);
  b.checked = on;
  b.dispatch('change');
}
const labelled = (dialog, label) => dialog.querySelector(`[aria-label="${label}"]`);
function pick(select, value) { select.value = value; select.dispatch('change'); }
const selectUnder = (dialog, text) => dialog.querySelectorAll('.field').find((f) => f.children[0]?.textContent === text).querySelector('select');
async function submit(dialog) { dialog.querySelector('form').dispatch('submit'); await settle(15); }
const sent = (org, end) => org.log.find((l) => l.method === 'POST' && l.path.endsWith(end))?.body;

async function openInvite(opts, change) {
  const m = await mount(createMembersPage, opts, change);
  m.dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'members.manage').click();
  await settle(15);
  return { ...m, d: m.dialog() };
}

test('invite: different access on two cameras, with limits on one, in one request', async () => {
  const { dom, org, d, dialog } = await openInvite();
  try {
    fill(d.querySelector('input'), 'sam@acme.test');
    tick(d, 'camera:cam-gate-1');
    pick(labelled(d, 'What they can do on Gate'), 'r-guard');
    tick(d, 'camera:cam-lobby-1');
    pick(labelled(d, 'What they can do on Lobby'), 'custom');
    const actions = labelled(d, 'Actions on Lobby');
    const recordings = actions.querySelectorAll('input').find((i) => i.getAttribute('value') === 'recordings');
    recordings.checked = true;
    recordings.dispatch('change');
    labelled(d, 'Limits on Lobby').click();
    await settle();
    selectUnder(dialog(), 'Recordings they can watch').value = '7';
    await submit(dialog());
    const summary = dom.texts(d.querySelector('.access-summary'));
    assert.match(summary, /sam@acme\.test can watch live.* on Gate\./);
    assert.match(summary, /watch recordings on Lobby\. \|\s+Recordings from the last 7 days/);
    assert.match(summary, /Nothing else in Acme/);
    await submit(d);
    const body = sent(org, '/invitations');
    assert.equal('roleId' in body, false, 'nothing across the organisation');
    assert.deepEqual(body.access, [{ resource: { type: 'camera', id: 'cam-gate-1' }, roleId: 'r-guard' },
      { resource: { type: 'camera', id: 'cam-lobby-1' }, playbackMaxDays: 7,
        permissions: ['exports.read', 'live.audio', 'live.view', 'playback.view', 'previews.view', 'recorders.read'] }]);
    assert.match(dialog().querySelector('input').value, /#\/invite\?token=/);
    dialog().close();
    await settle();
    assert.match(dom.texts(), /Guard on camera Gate/, 'the waiting invitation shows its access');
  } finally { dom.restore(); }
});

test('invite: everything is a role, and an Owner is offered Owner and Admin there', async () => {
  const { dom, org, d } = await openInvite();
  try {
    assert.equal(box(d, 'org').checked, false, 'nothing is ticked to begin with');
    fill(d.querySelector('input'), 'sam@acme.test');
    tick(d, 'org');
    const what = labelled(d, 'What they can do on everything');
    assert.deepEqual(what.options.map((o) => o.textContent), ['Owner', 'Admin', 'Viewer', 'Guard', 'Live only', 'Choose actions…']);
    await submit(d);
    assert.deepEqual(sent(org, '/invitations'), { email: 'sam@acme.test', roleId: 'r-viewer', access: [] });
  } finally { dom.restore(); }
});

test('invite: a bad address, nothing ticked, or a member\'s address keeps it open and sends nothing', async () => {
  const { dom, org, d } = await openInvite();
  try {
    fill(d.querySelector('input'), 'nope');
    await submit(d);
    assert.match(dom.texts(d), /Type the person's email address/);
    fill(d.querySelector('input'), 'sam@acme.test');
    await submit(d);
    assert.match(dom.texts(d), /Tick at least one place/);
    fill(d.querySelector('input'), 'RAVI@acme.test');
    await submit(d);
    assert.match(dom.texts(d), /Ravi Mehta is already a member/);
    assert.equal(d.open, true);
    assert.equal(org.log.some((l) => l.method === 'POST'), false);
  } finally { dom.restore(); }
});

test('copy access: the other person\'s role, shares, limits and groups are filled in', async () => {
  const { dom, org, d } = await openInvite();
  try {
    fill(d.querySelector('input'), 'sam@acme.test');
    pick(selectUnder(d, 'Copy access from (optional)'), 'user:u2');
    assert.match(dom.texts(d), /Copied from Ravi Mehta/);
    assert.equal(box(d, 'recorder:rec-lobby').checked, true);
    await submit(d);
    assert.deepEqual(sent(org, '/invitations'), { email: 'sam@acme.test', roleId: 'r-admin', groupIds: ['g1'],
      access: [{ resource: { type: 'recorder', id: 'rec-lobby' }, roleId: 'r-viewer', ipAllow: ['203.0.113.0/24'] }] });
  } finally { dom.restore(); }
});

test('a member: opens with what they have; taking everything away leaves only the places', async () => {
  const { dom, org, menuItem, dialog } = await mount();
  try {
    await menuItem('Actions for Priya Shah', 'Give or change access');
    const d = dialog();
    assert.equal(box(d, 'org').checked, true);
    assert.equal(box(d, 'site:s-main').checked, true);
    await submit(d);
    assert.match(dom.texts(d), /Nothing has changed yet/);
    tick(d, 'org', false);
    tick(d, 'camera:cam-gate-1');
    assert.match(dom.texts(d.querySelector('.access-summary')), /Taken away: everything/);
    await submit(d);
    assert.deepEqual(sent(org, '/access'), { subject: { type: 'user', id: 'u3' }, roleId: 'r-places_only', revoke: [],
      seen: { roleId: 'r-viewer', grantIds: ['gr1'] },
      access: [{ resource: { type: 'camera', id: 'cam-gate-1' }, roleId: 'r-live_only' }] });
    assert.match(dom.texts(), /Priya Shah: access saved/);
  } finally { dom.restore(); }
});

test('a refusal from the server stays in the screen', async () => {
  const { dom, menuItem, dialog } = await mount(createMembersPage, {}, (s) => { s.refuseAccess = true; });
  try {
    await menuItem('Actions for Priya Shah', 'Give or change access');
    const d = dialog();
    tick(d, 'camera:cam-gate-1');
    await submit(d);
    assert.equal(d.open, true);
    assert.match(dom.texts(d), /can't give more access than you have/);
  } finally { dom.restore(); }
});

test('someone else changed their access meanwhile: nothing is saved, and it says so', async () => {
  const { dom, org, menuItem, dialog } = await mount();
  try {
    await menuItem('Actions for Priya Shah', 'Give or change access');
    const d = dialog();
    tick(d, 'camera:cam-gate-1');
    org.state.grants = [...org.state.grants, { id: 'gr8', subject: { type: 'user', id: 'u3' }, resource: { type: 'camera', id: 'cam-gate-1' }, roleId: 'r-viewer' }];
    await submit(d);
    assert.equal(d.open, true);
    assert.match(dom.texts(d), /Someone else changed this/);
    assert.equal(org.state.grants.some((g) => g.subject.id === 'u3' && g.roleId === 'r-live_only'), false);
  } finally { dom.restore(); }
});

test('the same limits for every place: a share keeps the hours and networks the plan has locked', async () => {
  const locked = { schedule: { tz: 'UTC', windows: [{ days: [1], from: '09:00', to: '18:00' }] }, ipAllow: ['203.0.113.0/24'] };
  const mine = { id: 'gr7', subject: { type: 'user', id: 'u3' }, resource: { type: 'camera', id: 'cam-gate-1' }, roleId: 'r-guard', ...locked };
  const { dom, org, menuItem, dialog } = await mount(createMembersPage, { features: { 'sharing.schedules': false, 'sharing.ipAllowlist': false } },
    (s) => { s.grants = [...s.grants, mine]; });
  try {
    await menuItem('Actions for Priya Shah', 'Give or change access');
    const d = dialog();
    tick(d, 'camera:cam-lobby-1');
    labelled(d, 'Limits on Lobby').click();
    await settle();
    selectUnder(dialog(), 'Recordings they can watch').value = '7';
    const every = dialog().querySelectorAll('.check').find((l) => dom.texts(l).includes('every ticked place')).querySelector('input');
    every.checked = true;
    await submit(dialog());
    await submit(d);
    const gate = sent(org, '/access').access.find((p) => p.resource.id === 'cam-gate-1');
    assert.deepEqual(gate, { resource: { type: 'camera', id: 'cam-gate-1' }, roleId: 'r-guard', playbackMaxDays: 7, ...locked });
    assert.deepEqual(sent(org, '/access').access.find((p) => p.resource.id === 'cam-lobby-1').schedule, undefined);
  } finally { dom.restore(); }
});

test('someone above me: their role is locked, the rest can still change', async () => {
  const orgPerms = PERMISSIONS.filter((p) => p.entitled && p.key !== 'recorders.manage').map((p) => p.key);
  const { dom, org, menuItem, dialog } = await mount(createMembersPage, { orgPerms });
  try {
    await menuItem('Actions for Ravi Mehta', 'Give or change access');
    const d = dialog();
    assert.equal(box(d, 'org').disabled, true);
    assert.match(dom.texts(d), /Admin: you can't change this role/);
    tick(d, 'camera:cam-gate-1');
    pick(selectUnder(d, 'Set every ticked place to'), 'r-guard');
    await submit(d);
    assert.equal('roleId' in sent(org, '/access'), false);
  } finally { dom.restore(); }
});

test('a group: its shares, everything as a share, and a camera no longer listed can be taken away', async () => {
  const lost = { id: 'gr9', subject: { type: 'group', id: 'g1' }, resource: { type: 'camera', id: 'cam-gone' }, roleId: 'r-viewer' };
  const { dom, org, menuItem, dialog } = await mount(createGroupsPage, {}, (s) => { s.grants = [...s.grants, lost]; });
  try {
    await menuItem('Options for Managers', 'Set all access');
    const d = dialog();
    assert.equal(box(d, 'org').checked, true);
    assert.match(dom.texts(d), /Everyone in Managers can/);
    assert.match(dom.texts(d), /no longer here/);
    tick(d, 'camera:cam-gone', false);
    await submit(d);
    assert.deepEqual(sent(org, '/access'), { subject: { type: 'group', id: 'g1' }, access: [], revoke: ['gr9'], seen: { grantIds: ['gr2', 'gr9'] } });
  } finally { dom.restore(); }
});

test('someone who cannot make roles is told so, and nothing is sent', async () => {
  const { dom, org, d } = await openInvite({ features: { 'roles.custom': false } });
  try {
    fill(d.querySelector('input'), 'sam@acme.test');
    tick(d, 'camera:cam-gate-1');
    pick(labelled(d, 'What they can do on Gate'), 'custom');
    const move = labelled(d, 'Actions on Gate').querySelectorAll('input').find((i) => i.getAttribute('value') === 'move');
    move.checked = true;
    move.dispatch('change');
    await submit(d);
    assert.match(dom.texts(d), /No role has exactly the actions you chose for Gate/);
    assert.equal(sent(org, '/invitations'), undefined);
  } finally { dom.restore(); }
});

test('find narrows the places and keeps what is above them', async () => {
  const change = (s) => { s.recorders = [...s.recorders, ...Array.from({ length: 8 }, (_, i) => ({ id: `x${i}`, uuid: `rec-x${i}`, name: `Shop ${i}`, siteId: 's-main' }))]; };
  const { dom, d } = await openInvite({}, change);
  try {
    const hidden = (key) => box(d, key).closest('li').hidden;
    fill(d.querySelector('.access-find'), 'parking');
    assert.deepEqual(['camera:cam-gate-2', 'recorder:rec-gate', 'camera:cam-gate-1', 'recorder:rec-x1'].map(hidden), [false, false, true, true]);
    fill(d.querySelector('.access-find'), '');
    assert.equal(hidden('recorder:rec-x1'), false);
  } finally { dom.restore(); }
});

test('see what they see: each place, what they can do, and where it comes from; only reads', async () => {
  const limits = { validFrom: null, validUntil: null, schedule: null, ipAllow: null, playbackMaxDays: 7 };
  const gate = { type: 'camera', id: 'cam-gate-1', name: 'Gate' };
  const view = { member: { id: 'u3', name: 'Priya Shah', email: 'p@acme.test', status: 'suspended' }, role: { id: 'r-places_only', name: 'Chosen places only' },
    groups: [], orgNetworks: true, otherOrgShares: false, places: [{ resource: gate, permissions: ['live.view'], from: [
      { kind: 'share', name: null, role: { name: 'Guard' }, on: gate, state: 'working', permissions: ['live.view'], ...limits },
      { kind: 'group', name: 'Managers', role: { name: 'Viewer' }, on: { type: 'site', id: 's1', name: 'Main' }, state: 'outside_hours', permissions: ['playback.view'], ...limits }] }] };
  const { dom, org, menuItem, dialog } = await mount(createMembersPage, {}, (s) => { s.memberAccess = view; });
  try {
    const before = org.log.length;
    await menuItem('Actions for Priya Shah', 'See what they see');
    const text = dom.texts(dialog());
    for (const words of [/What Priya Shah can see/, /Watch live/, /Shared with them as Guard · Recordings from the last 7 days/,
      /Through the group Managers as Viewer, on site Main/, /Not at this hour/, /suspended/, /own networks/]) assert.match(text, words);
    assert.deepEqual([...new Set(org.log.slice(before).map((l) => l.method))], ['GET']);
  } finally { dom.restore(); }
});

test('the invitation page says that only chosen places are given', () => {
  const inv = { org: { name: 'Acme' }, role: { name: 'Chosen places only' }, invitedBy: { name: 'Ana' }, placesOnly: true };
  assert.equal(invitationIntro(inv), 'Ana invited you to join Acme. You\'ll see only the places chosen for you.');
});
