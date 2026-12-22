import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createSupportAccessPage, requestText, whoText } from '../public/js/org/support-access-page.js';
import { SETTINGS_PAGES } from '../public/js/org/settings-pages.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

async function mount(opts = {}) {
  const dom = installAuthDom({ hash: '#/settings/security' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createSupportAccessPage(dom.body, { api: createOrgApi(request), caps });
  await page.enter();
  await settle();
  return { dom, org };
}

const button = (dom, label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const switches = (dom) => dom.findAll('input').filter((i) => i.getAttribute('role') === 'switch');

test('support access words', () => {
  assert.equal(whoText({ via: 'platform' }), 'Platform support');
  assert.equal(whoText({ via: 'integrator', staffName: 'Sam' }), 'Sam · Your integrator');
  assert.equal(requestText({ mode: 'enter', minutes: 60, write: false }), 'Look around, read-only, 1 hour');
  assert.equal(requestText({ mode: 'impersonate', targetName: 'Ravi', minutes: 30, write: true }), 'View as Ravi, can change things, 30 minutes');
  assert.equal(requestText({ mode: 'impersonate', minutes: 120 }), 'View as a member, read-only, 2 hours');
  const tab = SETTINGS_PAGES.find((p) => p.sub === 'security');
  assert.equal(tab.label, 'Support access');
  assert.deepEqual(tab.perm.split(' '), ['support.approve', 'audit.read', 'org.owner']);
});

test('the page shows the setting, the waiting request with the member\'s name, and live and past sessions', async () => {
  const { dom } = await mount();
  try {
    const text = dom.texts();
    assert.match(text, /Support access needs our approval/);
    assert.equal(switches(dom)[0].checked, true);
    assert.equal(switches(dom)[1].checked, true, 'emails are on unless turned off');
    assert.match(text, /Sam Support: View as Ravi Mehta, read-only, 30 minutes/);
    assert.match(text, /Ravi cannot see the lobby camera/);
    assert.match(text, /Denied .*Not this week/);
    assert.match(text, /Sam Support · Platform support: Look around, read-only, 1 hour.*Live now, until/s);
    assert.match(text, /Ines Okafor · Your integrator: View as Priya Shah, can change things.*Time ran out/s);
    assert.ok(button(dom, 'End the session of Sam Support · Platform support'));
    assert.equal(button(dom, 'End the session of Ines Okafor · Your integrator'), undefined, 'an ended session has no End');
  } finally {
    dom.restore();
  }
});

test('turning the setting off saves it under security', async () => {
  const { dom, org } = await mount();
  try {
    const input = switches(dom)[0];
    input.checked = false;
    input.dispatch('change');
    await settle(10);
    const patch = org.log.find((l) => l.method === 'PATCH');
    assert.equal(patch.path, 'api/orgs/o1');
    assert.deepEqual(patch.body, { security: { supportApprovalRequired: false } });
    assert.equal(org.state.orgSecurity.supportApprovalRequired, false);
    assert.match(dom.texts(), /Support no longer needs your approval/);
  } finally {
    dom.restore();
  }
});

test('a refused save puts the switch back and says why', async () => {
  const { dom, org } = await mount();
  try {
    org.state.refuseOrgPatch = true;
    const input = switches(dom)[1];
    input.checked = false;
    input.dispatch('change');
    await settle(10);
    assert.equal(switches(dom)[1].checked, true);
    assert.match(dom.texts(), /Not in your plan/, 'NOT_IN_PLAN in the app\'s words');
  } finally {
    dom.restore();
  }
});

test('without the feature the approval switch is off with "Not in your plan", and no requests are asked for', async () => {
  const perms = createMockOrgServer({ auth: { fetch: () => undefined } }).state.orgPerms.filter((p) => p !== 'support.approve');
  const { dom, org } = await mount({ features: { 'support.approvalRequired': false }, orgPerms: perms });
  try {
    assert.equal(switches(dom)[0].disabled, true);
    assert.match(dom.texts(), /Not in your plan/);
    assert.equal(org.log.some((l) => l.path.endsWith('approval-requests')), false);
    assert.doesNotMatch(dom.texts(), /Requests for access/);
    assert.ok(button(dom, 'End the session of Sam Support · Platform support'), 'an Owner can still end a session');
  } finally {
    dom.restore();
  }
});

test('approve with a note sends it and the request shows as approved', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'Approve Sam Support\'s request').click();
    await settle();
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /can start within the next hour/);
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'note').value = 'Fine, Ravi agreed';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/approval-requests/ar1/approve');
    assert.deepEqual(post.body, { note: 'Fine, Ravi agreed' });
    assert.match(dom.texts(), /Approved .*Fine, Ravi agreed/);
    assert.equal(button(dom, 'Approve Sam Support\'s request'), undefined);
  } finally {
    dom.restore();
  }
});

test('deny without a note sends an empty body', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'Deny Sam Support\'s request').click();
    await settle();
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    const post = org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/approval-requests/ar1/deny');
    assert.deepEqual(post.body, {});
    assert.equal(org.state.approvalRequests.find((r) => r.id === 'ar1').status, 'denied');
  } finally {
    dom.restore();
  }
});

test('End now ends a live session after a confirm', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'End the session of Sam Support · Platform support').click();
    await settle();
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.ok(org.log.some((l) => l.method === 'POST' && l.path === 'api/orgs/o1/support-sessions/os-live/end'));
    assert.match(dom.texts(), /The support session has ended/);
    assert.match(dom.texts(), /Ended by your organisation/);
  } finally {
    dom.restore();
  }
});

test('without members.read the sessions still name who was viewed as: the server names them', async () => {
  const { dom, org } = await mount({ orgPerms: ['audit.read'] });
  try {
    assert.equal(org.log.some((l) => l.path.endsWith('/members')), false, 'no member list is asked for');
    assert.match(dom.texts(), /Ines Okafor · Your integrator: View as Priya Shah/);
  } finally {
    dom.restore();
  }
});

test('audit.read only: sessions are listed without End, the setting cannot be changed', async () => {
  const { dom, org } = await mount({ orgPerms: ['members.read', 'audit.read'] });
  try {
    assert.match(dom.texts(), /Live now/);
    assert.equal(button(dom, 'End the session of Sam Support · Platform support'), undefined);
    assert.ok(switches(dom).every((s) => s.disabled));
    assert.equal(org.log.some((l) => l.path.endsWith('approval-requests')), false);
  } finally {
    dom.restore();
  }
});
