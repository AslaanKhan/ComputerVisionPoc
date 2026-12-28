import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createPlatformApi } from '../public/js/platform/platform-api.js';
import { enterDialog, minutesText, startOutcome, supportErrorMessage, viewAsDialog } from '../public/js/platform/support-dialogs.js';
import { breakGlassDialog, breakGlassFields } from '../public/js/platform/break-glass-dialog.js';
import { deleteOrgDialog, restoreOrgDialog } from '../public/js/platform/org-delete-dialog.js';
import { approvalFor } from '../public/js/platform/approval-memory.js';
import { scopeChoices, scopeEntries } from '../public/js/platform/staff-scope.js';
import { createStaffPage, healthWords, scopeText } from '../public/js/platform/staff-page.js';
import { createSupportPage, modeText, statusText } from '../public/js/platform/support-page.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const STAFF = ['platform.orgs.read', 'platform.orgs.manage', 'platform.orgs.enter', 'platform.impersonate', 'platform.staff.manage'];

async function setup(platformPerms = STAFF) {
  const dom = installAuthDom({ hash: '#/platform' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, platformPerms });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, caps, api: createPlatformApi(request) };
}

const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const byName = (dialog, name) => dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === name);

test('support words', () => {
  assert.equal(minutesText(30), '30 minutes');
  assert.equal(minutesText(60), '1 hour');
  assert.equal(minutesText(240), '4 hours');
  assert.deepEqual(startOutcome({ session: {} }), { started: true });
  assert.ok(startOutcome({ pending: { approvalRequestId: 'a' } }).pending);
  assert.ok(startOutcome({ approvalRequestId: 'a' }).pending);
  assert.match(supportErrorMessage({ code: 'TARGET_IS_STAFF' }), /can't be viewed as/);
  assert.equal(scopeText({ orgScope: 'all' }), 'Every org');
  assert.equal(scopeText({ orgScope: 'list', orgs: [{ name: 'SecureCo', includeChildren: true }] }), 'SecureCo and its customers');
  assert.match(healthWords({ warnings: [{ code: 'TOO_FEW_SUPER_ADMINS', have: 1 }] })[0].text, /There is 1 Super Admin/);
  assert.deepEqual(healthWords({ warnings: [{ code: 'PASSKEYS_UNAVAILABLE', withPasskey: 0 }] }), [], 'passkeys being off is nothing to act on');
  assert.equal(modeText({ mode: 'impersonate', targetName: 'Priya' }), 'View as Priya');
  assert.match(statusText({ endedAt: '2026-12-21T09:20:00Z', endedReason: 'expired', expiresAt: '2026-12-21T09:30:00Z' }), /^Time ran out/);
});

test('enter: needs a reason of a sentence, sends the time limit, then goes into the org', async () => {
  const { dom, org, api } = await setup();
  try {
    let started = 0;
    const done = enterDialog({ api, org: { id: 'o1', name: 'Acme' }, onStarted: () => { started += 1; } });
    await settle();
    const dialog = lastDialog(dom);
    assert.equal(dialog.querySelector('select').value, '60');
    byName(dialog, 'support-reason').value = 'short';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /at least 10 characters/);
    byName(dialog, 'support-reason').value = 'Customer reports camera 3 offline';
    byName(dialog, 'support-ticket').value = 'T-2001';
    dialog.querySelector('select').value = '30';
    dialog.querySelector('form').dispatch('submit');
    assert.equal(await done, true);
    assert.equal(started, 1);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { orgId: 'o1', mode: 'enter', reason: 'Customer reports camera 3 offline', minutes: 30, ticketRef: 'T-2001' });
  } finally {
    dom.restore();
  }
});

test('enter: an org that requires approval gets a request instead, and says so', async () => {
  const { dom, api } = await setup();
  try {
    let started = 0;
    const done = enterDialog({ api, org: { id: 'o4', name: 'Gamma Retail' }, onStarted: () => { started += 1; } });
    await settle();
    const dialog = lastDialog(dom);
    byName(dialog, 'support-reason').value = 'Customer asked for help with exports';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.match(dom.texts(lastDialog(dom)), /Gamma Retail requires its approval/);
    lastDialog(dom).querySelector('form').dispatch('submit');
    assert.equal(await done, false);
    assert.equal(started, 0);
  } finally {
    dom.restore();
  }
});

function memoryStorage() {
  const map = new Map();
  return { getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => map.set(k, String(v)), removeItem: (k) => map.delete(k) };
}

async function askToEnter(dom, api, memory, minutes = '60') {
  const done = enterDialog({ api, org: { id: 'o4', name: 'Gamma Retail' }, onStarted: () => undefined, memory });
  await settle();
  const dialog = lastDialog(dom);
  byName(dialog, 'support-reason').value = 'Customer asked for help with exports';
  dialog.querySelector('select').value = minutes;
  dialog.querySelector('form').dispatch('submit');
  await settle(10);
  const after = lastDialog(dom);
  const shown = after ? dom.texts(after) : '';
  if (after && after !== dialog) after.querySelector('form').dispatch('submit');
  return { done, shown, intro: dom.texts(dialog) };
}

test('approval: the request is kept; once approved, the next Enter sends its id and starts; a stale one is asked again', async () => {
  const { dom, org, api } = await setup();
  const memory = { storage: memoryStorage(), now: Date.parse('2026-12-22T10:00:00Z') };
  try {
    const first = await askToEnter(dom, api, memory);
    assert.equal(await first.done, false);
    const request = org.state.platformApprovals[0];
    assert.equal(approvalFor({ orgId: 'o4', mode: 'enter', minutes: 60 }, memory).id, request.id);
    assert.equal(approvalFor({ orgId: 'o4', mode: 'enter', minutes: 60 }, memory).expiresAt, Date.parse(request.expiresAt),
      'kept until the server says the request runs out (202 expiresAt)');
    assert.equal(org.log.filter((l) => l.method === 'POST')[0].body.approvalRequestId, undefined);

    const again = await askToEnter(dom, api, memory);
    assert.match(again.intro, /asked for its approval earlier/);
    assert.match(again.shown, /none of its owners has approved it yet/, 'still pending: the same request, said so');
    assert.equal(await again.done, false);
    assert.equal(org.state.platformApprovals.length, 1, 'no second request');

    request.status = 'approved';
    const third = await askToEnter(dom, api, memory, '30');
    assert.equal(await third.done, true);
    const sent = org.log.filter((l) => l.method === 'POST').at(-1).body;
    assert.equal(sent.approvalRequestId, request.id, 'the approval is spent');
    assert.equal(sent.minutes, 30);
    assert.equal(request.status, 'used');
    assert.equal(approvalFor({ orgId: 'o4', mode: 'enter', minutes: 30 }, memory), null, 'forgotten once spent');
  } finally {
    dom.restore();
  }
});

test('break-glass: a red warning first, 30 characters of reason, at most an hour; sent with breakGlass', async () => {
  const { dom, org, api } = await setup([...STAFF, 'platform.breakGlass']);
  try {
    assert.match(dom.texts(breakGlassFields({ id: 'o4' }, []).nodes[0]), /Enter the organisation/);
    let started = 0;
    const members = [{ userId: 'u3', name: 'Priya Shah', email: 'priya@gamma.test', roleKey: 'viewer', roleName: 'Viewer', status: 'active' }];
    const done = breakGlassDialog({ api, org: { id: 'o4', name: 'Gamma Retail' }, members, onStarted: () => { started += 1; } });
    await settle();
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /Every owner of Gamma Retail and every other Super Admin is emailed now, Gamma Retail sees a red banner/);
    const [mode, , time] = dialog.querySelectorAll('select');
    assert.deepEqual(time.options.map((o) => o.value), ['15', '30', '60']);
    byName(dialog, 'breakglass-reason').value = 'Fire at the store';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /at least 30 characters/);
    assert.equal(org.log.some((l) => l.method === 'POST'), false);
    mode.value = 'impersonate';
    mode.dispatch('change');
    byName(dialog, 'breakglass-reason').value = 'Fire at the store, police need the camera 2 recording now';
    dialog.querySelector('form').dispatch('submit');
    assert.equal(await done, true);
    assert.equal(started, 1);
    const body = org.log.find((l) => l.method === 'POST').body;
    assert.deepEqual(body, { orgId: 'o4', mode: 'impersonate', targetUserId: 'u3', reason: 'Fire at the store, police need the camera 2 recording now', minutes: 30, breakGlass: true });
    assert.equal(org.state.supportSessions[0].breakGlass, true);
  } finally {
    dom.restore();
  }
});

test('delete: the slug typed out and a reason; a protected org needs the extra tick; restore ends it', async () => {
  const { dom, org, api } = await setup([...STAFF, 'platform.orgs.delete']);
  try {
    const target = { id: 'o1', name: 'Acme', slug: 'acme' };
    let done = deleteOrgDialog({ api, org: target });
    await settle();
    let dialog = lastDialog(dom);
    byName(dialog, 'confirm-slug').value = 'acm';
    byName(dialog, 'reason').value = 'Customer closed the account';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /Type acme exactly/);
    byName(dialog, 'confirm-slug').value = 'acme';
    dialog.querySelector('form').dispatch('submit');
    assert.equal((await done).status, 'pending_deletion');
    assert.deepEqual(org.log.find((l) => l.method === 'DELETE').body, { confirmSlug: 'acme', reason: 'Customer closed the account' });

    done = restoreOrgDialog({ api, org: target });
    await settle();
    dialog = lastDialog(dom);
    byName(dialog, 'reason').value = 'Deleted by mistake';
    dialog.querySelector('form').dispatch('submit');
    assert.equal((await done).status, 'active');

    org.state.platformOrgs = org.state.platformOrgs.map((o) => (o.id === 'o3' ? { ...o, slug: 'moreyeahs' } : o));
    const ours = { id: 'o3', name: 'MoreYeahs', slug: 'moreyeahs' };
    done = deleteOrgDialog({ api, org: ours });
    await settle();
    dialog = lastDialog(dom);
    const box = dialog.querySelectorAll('input').find((i) => i.getAttribute('type') === 'checkbox');
    assert.equal(dialog.querySelector('.plat-protected').hidden, false, 'shown at once for a known protected org');
    byName(dialog, 'confirm-slug').value = 'moreyeahs';
    byName(dialog, 'reason').value = 'Testing the protection';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /Tick the box/);
    box.checked = true;
    dialog.querySelector('form').dispatch('submit');
    assert.equal((await done).status, 'pending_deletion');
    assert.equal(org.log.filter((l) => l.method === 'DELETE').at(-1).body.confirmProtected, true);
  } finally {
    dom.restore();
  }
});

test('view as: picks a member from the flat list, 30 minutes by default, at most two hours', async () => {
  const { dom, org, api } = await setup();
  try {
    const { items, truncated } = await api.orgMembers('o1');
    assert.equal(truncated, false);
    assert.equal(items.some((m) => m.userId === 'u-ana@example.com'), false, 'platform staff are never listed');
    const done = viewAsDialog({ api, org: { id: 'o1', name: 'Acme' }, members: items, truncated, onStarted: () => undefined });
    await settle();
    const dialog = lastDialog(dom);
    const [person, time] = dialog.querySelectorAll('select');
    assert.deepEqual(person.options.map((o) => o.textContent), ['Ravi Mehta (ravi@acme.test)', 'Priya Shah (priya.shah.long.address@acme-security-services.test)']);
    assert.equal(time.value, '30');
    assert.deepEqual(time.options.map((o) => o.value), ['15', '30', '60', '120']);
    person.value = 'u3';
    byName(dialog, 'support-reason').value = 'Priya cannot see the lobby camera';
    dialog.querySelector('form').dispatch('submit');
    assert.equal(await done, true);
    const body = org.log.find((l) => l.method === 'POST').body;
    assert.equal(body.mode, 'impersonate');
    assert.equal(body.targetUserId, 'u3');
    assert.equal(body.minutes, 30);
  } finally {
    dom.restore();
  }
});

test('view as: a cut-short list says so, and the search box asks the server with q', async () => {
  const { dom, org, api } = await setup();
  try {
    org.state.membersPage = 1;
    const first = await api.orgMembers('o1');
    assert.equal(first.truncated, true);
    const done = viewAsDialog({ api, org: { id: 'o1', name: 'Acme' }, members: first.items, truncated: first.truncated, onStarted: () => undefined });
    await settle();
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /Only the first people are listed\. Search to find someone else\./);
    const search = byName(dialog, 'person-search');
    search.value = 'priya';
    dialog.querySelectorAll('button').find((b) => b.textContent === 'Search').click();
    await settle(5);
    const asked = org.log.filter((l) => l.method === 'GET' && l.path.endsWith('/members')).at(-1);
    assert.equal(asked.query, 'q=priya');
    const [person] = dialog.querySelectorAll('select');
    assert.deepEqual(person.options.map((o) => o.value), ['u3']);
    assert.equal(person.value, 'u3');
    assert.doesNotMatch(dom.texts(dialog), /Only the first people/);
    search.value = 'nobody-here';
    search.dispatch('keydown', { key: 'Enter' });
    await settle(5);
    assert.match(dom.texts(dialog), /Nobody matches "nobody-here"/);
    byName(dialog, 'support-reason').value = 'Priya cannot see the lobby camera';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /Pick the person to view as/);
    assert.equal(org.log.some((l) => l.method === 'POST'), false);
    dialog.close('');
    assert.equal(await done, false);
  } finally {
    dom.restore();
  }
});

test('staff page: health note, table, and adding someone for some orgs only', async () => {
  const { dom, org, api, caps } = await setup();
  try {
    const page = createStaffPage(dom.body, { api, caps });
    await page.enter();
    await settle();
    assert.match(dom.texts(), /There is 1 Super Admin/);
    assert.match(dom.texts(), /Sam Lee.*Support.*SecureCo and its customers/s);
    dom.findAll('button').find((b) => /Add staff/.test(dom.texts(b))).click();
    await settle(10);
    const dialog = lastDialog(dom);
    dialog.querySelector('input').value = 'new@platform.test';
    const [, scope] = dialog.querySelectorAll('select');
    scope.value = 'list';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(dom.texts(dialog), /Tick at least one org/);
    dialog.querySelectorAll('input').find((i) => i.value === 'o1').checked = true;
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { email: 'new@platform.test', roleKey: 'support', orgScope: 'list', orgs: [{ orgId: 'o1', includeChildren: false }] });
  } finally {
    dom.restore();
  }
});

test('staff scope: every org listed, customers hinted, customers per integrator; unknown orgs kept', () => {
  const choices = scopeChoices([{ id: 'o2', name: 'SecureCo', kind: 'integrator' }, { id: 'o3', name: 'Beta', kind: 'business', parentOrgId: 'o2' },
    { id: 'o9', name: 'NVR Platform', kind: 'platform' }]);
  assert.deepEqual(choices.orgs.map((o) => [o.value, o.hint ?? '']), [['o2', ''], ['o3', 'Customer of SecureCo']]);
  assert.deepEqual(choices.integrators.map((o) => o.value), ['o2']);
  assert.deepEqual(scopeEntries(['o3'], ['o2'], [{ orgId: 'gone', includeChildren: true }], new Set(['o2', 'o3'])),
    [{ orgId: 'o3', includeChildren: false }, { orgId: 'o2', includeChildren: true }, { orgId: 'gone', includeChildren: true }]);
});

test('staff page: changing orgs pages through every org first and sends customers per org', async () => {
  const { dom, org, api, caps } = await setup();
  org.state.orgsPage = 2;
  try {
    const page = createStaffPage(dom.body, { api, caps });
    await page.enter();
    await settle();
    dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'Options for Sam Lee').click();
    dom.findAll('button').find((b) => dom.texts(b).includes('Change role or orgs')).click();
    await settle(15);
    assert.equal(org.log.filter((l) => l.path.startsWith('api/platform/orgs')).length, 3, 'five orgs, two a page');
    const dialog = lastDialog(dom);
    const box = (legend, value) => dialog.querySelectorAll('fieldset').find((f) => dom.texts(f).startsWith(legend))
      .querySelectorAll('input').find((i) => i.value === value);
    assert.equal(box('Orgs', 'o2').checked, true);
    assert.equal(box('Also cover', 'o2').checked, true);
    assert.ok(box('Orgs', 'o4'), 'a customer on the last page is listed');
    box('Orgs', 'o2').checked = false;
    box('Orgs', 'o2').dispatch('change');
    assert.equal(box('Also cover', 'o2').checked, false, 'unticking the org unticks its customers');
    box('Also cover', 'o2').checked = true;
    box('Also cover', 'o2').dispatch('change');
    assert.equal(box('Orgs', 'o2').checked, true, 'ticking its customers ticks the org');
    box('Also cover', 'o2').checked = false;
    box('Orgs', 'o4').checked = true;
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'PATCH').body.orgs, [{ orgId: 'o2', includeChildren: false }, { orgId: 'o4', includeChildren: false }]);
  } finally {
    dom.restore();
  }
});

test('support sessions: live and past, End on a live one', async () => {
  const { dom, org, api, caps } = await setup();
  try {
    const page = createSupportPage(dom.body, { api, caps });
    await page.enter();
    await settle();
    const text = dom.texts();
    assert.match(text, /Beta Stores.*View as Priya Shah.*Read-only/s);
    assert.match(text, /Acme.*Enter.*Can change things.*Live until/s);
    dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'End the session in Acme').click();
    await settle();
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.ok(org.log.some((l) => l.path === 'api/platform/support-sessions/ss-live/end'));
    assert.match(dom.texts(), /The session has ended/);
    assert.equal(dom.findAll('button').some((b) => b.textContent === 'End'), false);
  } finally {
    dom.restore();
  }
});

test('staff page: Remove from staff sends the reason; the server answers no data and the list says they are gone', async () => {
  const { dom, org, api, caps } = await setup();
  try {
    const page = createStaffPage(dom.body, { api, caps });
    await page.enter();
    await settle();
    dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'Options for Sam Lee').click();
    dom.findAll('button').find((b) => dom.texts(b).includes('Remove from staff')).click();
    await settle(5);
    const dialog = lastDialog(dom);
    dialog.querySelector('textarea, input').value = 'Left the support team';
    dialog.querySelector('form').dispatch('submit');
    await settle(15);
    const removal = org.log.find((l) => l.method === 'DELETE');
    assert.equal(removal.path, 'api/platform/staff/u-sam');
    assert.deepEqual(removal.body, { reason: 'Left the support team' });
    assert.match(dom.texts(), /Sam Lee is no longer staff/);
    assert.doesNotMatch(dom.texts(), /SecureCo and its customers/, 'gone from the table');
  } finally {
    dom.restore();
  }
});
