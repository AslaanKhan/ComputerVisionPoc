import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createRolesPage, roleErrorMessage } from '../public/js/org/roles-page.js';
import {
  copyablePermissions, groupPermissions, NOT_IN_PLAN, NOT_YOURS, switchState,
} from '../public/js/org/permission-groups.js';
import { createCaps } from '../public/js/caps.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer, PERMISSIONS } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

test('permissions are grouped by area, in order, with unknown ones under Other', () => {
  const groups = groupPermissions([...PERMISSIONS, { key: 'future.thing' }, { key: 'platform.audit.read' }]);
  assert.deepEqual(groups.map((g) => g.name), ['Live', 'Recordings', 'Recorders', 'Settings', 'Sharing', 'Administration', 'Other']);
  assert.deepEqual(groups.at(-1).items.map((p) => p.key), ['future.thing']);
  assert.equal(groups[0].items[0].key, 'live.view');
});

test('a switch is off when the plan lacks it, or I do not hold it', () => {
  const mine = new Set(['live.view']);
  assert.deepEqual(switchState({ key: 'talk.use', entitled: false }, { readOnly: false, mine }), { disabled: true, reason: NOT_IN_PLAN });
  assert.deepEqual(switchState({ key: 'live.hd', entitled: true }, { readOnly: false, mine }), { disabled: true, reason: NOT_YOURS });
  assert.deepEqual(switchState({ key: 'live.view', entitled: true }, { readOnly: false, mine }), { disabled: false, reason: '' });
  assert.deepEqual(switchState({ key: 'live.view', entitled: true }, { readOnly: true, mine }), { disabled: true, reason: '' });
  assert.deepEqual(copyablePermissions(['live.view', 'live.hd', 'talk.use'], PERMISSIONS, new Set(['live.view', 'talk.use'])), ['live.view']);
});

test('refusals in plain words', () => {
  assert.match(roleErrorMessage({ code: 'STALE' }), /Someone else changed this role/);
  assert.match(roleErrorMessage({ code: 'ROLE_IN_USE', details: { members: 1 } }), /still given to 1 member/);
});

async function mountRoles(opts = {}) {
  const dom = installAuthDom({ hash: '#/settings/roles' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createRolesPage(dom.body, { api: createOrgApi(request), caps });
  await page.enter();
  await settle();
  const button = (text) => dom.findAll('button').find((b) => b.textContent === text || b.getAttribute('aria-label') === text);
  const switches = () => dom.findAll('.diag-switch-input');
  return { dom, org, button, switches };
}

test('built-in roles open read-only', async () => {
  const { dom, button, switches } = await mountRoles();
  try {
    assert.match(dom.texts(), /Owner.*Admin.*Viewer/s);
    button('View Viewer').click();
    await settle();
    assert.equal(switches().length, 0, 'nothing that looks pressable');
    assert.ok(dom.findAll('.org-perm-line').length > 10);
    assert.match(dom.texts(), /: allowed/);
    assert.match(dom.texts(), /: not allowed/);
    assert.match(dom.texts(), /Built-in roles can't be changed/);
    assert.equal(dom.findAll('button').some((b) => b.textContent === 'Save role'), false);
  } finally {
    dom.restore();
  }
});

test('a new role holds only what was switched on; plan-lacking switches are off', async () => {
  const { dom, org, button, switches } = await mountRoles();
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'roles.manage' && b.getAttribute('data-cap') === 'roles.custom' && b.className.includes('btn-primary')).click();
    await settle();
    const talk = switches().find((s) => s.value === 'talk.use');
    assert.equal(talk.disabled, true);
    assert.match(dom.texts(), /Not in your plan/);
    dom.find('#' + dom.findAll('input').find((i) => i.getAttribute('name') === 'role-name').getAttribute('id')).value = 'Night guard';
    assert.equal(dom.findAll('input').find((i) => i.getAttribute('name') === 'role-about').getAttribute('maxlength'), '300', 'as the server allows');
    switches().find((s) => s.value === 'live.view').checked = true;
    switches().find((s) => s.value === 'ptz.control').checked = true;
    dom.find('form').dispatch('submit');
    await settle(10);
    const sent = org.log.find((l) => l.method === 'POST' && l.path.endsWith('/roles')).body;
    assert.deepEqual(sent, { name: 'Night guard', description: '', permissions: ['live.view', 'ptz.control'] });
    assert.match(dom.texts(), /Made Night guard\./);
    assert.ok(button('Edit Night guard'));
  } finally {
    dom.restore();
  }
});

test('an edit sends If-Match; a stale one is refused in plain words', async () => {
  const { dom, org, button, switches } = await mountRoles();
  try {
    org.state.roles.push({ id: 'r9', name: 'Guards', builtin: false, permissions: ['live.view'], updatedAt: '2026-12-20T00:00:00.000Z' });
    const page = createRolesPage(dom.body, { api: createOrgApi(createRequest({ fetchImpl: org.fetch })), caps: { current: () => ({ org: { id: 'o1' } }), can: () => true, feature: () => true } });
    await page.enter();
    await settle();
    button('Edit Guards').click();
    await settle();
    switches().find((s) => s.value === 'live.hd').checked = true;
    org.state.roles.find((r) => r.id === 'r9').updatedAt = '2026-12-21T00:00:00.000Z'; // someone else saved
    dom.find('form').dispatch('submit');
    await settle(10);
    assert.equal(org.log.find((l) => l.method === 'PATCH').ifMatch, '2026-12-20T00:00:00.000Z');
    assert.match(dom.texts(), /Someone else changed this role/);
  } finally {
    dom.restore();
  }
});

test('a refused role shows each problem under its field (§12.9 details.issues), for a new role and an edit', async () => {
  const { dom, org, button, switches } = await mountRoles();
  const input = (name) => dom.findAll('input').find((i) => i.getAttribute('name') === name);
  const issueUnder = (name) => dom.findAll('.field').find((f) => f.querySelector('input')?.getAttribute('name') === name)
    ?.querySelector('.field-issue')?.textContent;
  try {
    dom.findAll('button').find((b) => b.getAttribute('data-perm') === 'roles.manage' && b.className.includes('btn-primary')).click();
    await settle();
    input('role-name').value = 'N'.repeat(61);
    input('role-about').value = 'd'.repeat(301);
    dom.find('form').dispatch('submit');
    await settle(10);
    assert.equal(issueUnder('role-name'), 'Use at most 60 characters.');
    assert.equal(issueUnder('role-about'), 'Use at most 300 characters.');
    assert.equal(input('role-about').getAttribute('aria-invalid'), 'true');

    org.state.roles.push({ id: 'r9', name: 'Guards', builtin: false, permissions: ['live.view'], updatedAt: '2026-12-20T00:00:00.000Z' });
    const page = createRolesPage(dom.body, { api: createOrgApi(createRequest({ fetchImpl: org.fetch })), caps: { current: () => ({ org: { id: 'o1' } }), can: () => true, feature: () => true } });
    await page.enter();
    await settle();
    button('Edit Guards').click();
    await settle();
    input('role-name').value = 'G'.repeat(61);
    switches().find((s) => s.value === 'live.view').checked = true;
    dom.find('form').dispatch('submit');
    await settle(10);
    assert.equal(issueUnder('role-name'), 'Use at most 60 characters.', 'an edit keeps the details when it rewraps the error');
  } finally {
    dom.restore();
  }
});

test('changing a built-in role is refused as BUILTIN_ROLE, in the server\'s words', async () => {
  const { dom, org } = await mountRoles();
  try {
    const res = await org.fetch('api/orgs/o1/roles/r-viewer', { method: 'PATCH', headers: { 'If-Match': '2026-12-01T00:00:00.000Z' }, body: JSON.stringify({ name: 'Mine' }) });
    const body = await res.json();
    assert.equal(res.status, 403);
    assert.equal(body.code, 'BUILTIN_ROLE');
  } finally {
    dom.restore();
  }
});
