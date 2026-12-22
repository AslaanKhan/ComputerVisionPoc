import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createSitesPage } from '../public/js/org/sites-page.js';
import { cellsFromWindows, scheduleGrid, scheduleText, windowsFromCells } from '../public/js/share/schedule-grid.js';
import { accessFor, badIp, conditionsProblem, conditionsText, parseIpList, subjectWords } from '../public/js/share/share-model.js';
import { createSharingPage, groupByResource } from '../public/js/share/sharing-page.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');

test('the weekly grid turns hours into windows, one per stretch with every day that has it', () => {
  const cells = cellsFromWindows([{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }, { days: [6], from: '10:00', to: '12:00' }]);
  assert.equal(cells.size, 5 * 9 + 2);
  assert.deepEqual(windowsFromCells(cells), [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }, { days: [6], from: '10:00', to: '12:00' }]);
  const night = cellsFromWindows([{ days: [7], from: '22:00', to: '06:00' }]);
  assert.ok(night.has('7:23') && night.has('1:0') && night.has('1:5') && !night.has('1:6'), 'Sunday night runs into Monday');
  assert.deepEqual(windowsFromCells(cellsFromWindows([{ days: [3], from: '20:00', to: '24:00' }])), [{ days: [3], from: '20:00', to: '24:00' }]);
  assert.ok(cellsFromWindows([{ days: [2], from: '09:30', to: '10:15' }]).has('2:10'), 'shown to the hour');
  assert.equal(scheduleText({ tz: 'America/New_York', windows: [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }, { days: [6, 7], from: '10:00', to: '14:00' }] }),
    'Weekdays 09:00–18:00; Weekends 10:00–14:00 (America/New York)');
});

test('who has access: own grants first, inherited ones say where they come from', () => {
  const grants = [
    { id: 'a', resource: { type: 'org', id: 'o1', name: 'Acme' } },
    { id: 'b', resource: { type: 'site', id: 's1', name: 'Main' } },
    { id: 'c', resource: { type: 'recorder', id: 'r1', name: 'Lobby NVR' } },
    { id: 'd', resource: { type: 'recorder', id: 'r2', name: 'Other' } },
    { id: 'e', resource: { type: 'camera', id: 'c1', name: 'Door' } },
  ];
  const camera = { type: 'camera', id: 'c1', name: 'Door', recorderId: 'r1', recorderName: 'Lobby NVR', siteId: 's1', siteName: 'Main' };
  assert.deepEqual(accessFor(camera, grants).map((x) => [x.grant.id, x.from]),
    [['e', null], ['c', 'from recorder Lobby NVR'], ['b', 'from site Main'], ['a', 'from the whole organisation']]);
  assert.deepEqual(accessFor({ type: 'site', id: 's1', name: 'Main' }, grants).map((x) => x.grant.id), ['b', 'a']);
});

test('conditions and checks in plain words', () => {
  assert.deepEqual(conditionsText({ validFrom: '2027-01-05T00:00:00Z', ipAllow: ['10.0.0.0/8', '192.0.2.1'], playbackMaxDays: 7 }, NOW),
    [`Not yet: starts ${new Date('2027-01-05T00:00:00Z').toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}`, 'Only from 2 networks', 'Recordings from the last 7 days']);
  assert.equal(subjectWords({ type: 'group', name: 'Managers' }), 'Managers (group)');
  assert.equal(subjectWords({ type: 'user', name: 'Ravi', email: 'r@x.test' }), 'Ravi (r@x.test)');
  assert.equal(subjectWords({ type: 'user', name: null }), 'Someone outside your organisation');
  assert.deepEqual(parseIpList(' 10.0.0.1\n\n192.0.2.0/24, 2001:db8::/32 '), ['10.0.0.1', '192.0.2.0/24', '2001:db8::/32']);
  assert.equal(badIp(['10.0.0.1', 'office']), 'office');
  assert.match(conditionsProblem({ validUntil: '2026-12-01T00:00:00Z' }, NOW), /has passed/);
  assert.match(conditionsProblem({ validFrom: '2027-02-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' }, NOW), /end after it starts/);
  assert.match(conditionsProblem({ windows: [] }, NOW), /at least one hour/);
  assert.match(conditionsProblem({ ipAllow: ['nope'] }, NOW), /"nope" is not an address/);
  assert.equal(conditionsProblem({ validFrom: null, validUntil: null, windows: null, ipAllow: null }, NOW), null);
});

test('grid: Space or Enter turns an hour on, the arrows move the one tab stop', () => {
  const dom = installAuthDom();
  try {
    let changes = 0;
    const grid = scheduleGrid({ onChange: () => { changes += 1; } });
    const cells = grid.node.querySelectorAll('button.share-cell');
    assert.equal(cells.length, 7 * 24);
    assert.equal(cells.filter((c) => c.getAttribute('tabindex') === '0').length, 1);
    const monNine = cells[9];
    monNine.dispatch('click', { detail: 0 });
    assert.equal(monNine.getAttribute('aria-selected'), 'true');
    assert.deepEqual(grid.windows(), [{ days: [1], from: '09:00', to: '10:00' }]);
    monNine.dispatch('keydown', { key: 'ArrowRight' });
    assert.equal(cells[10].getAttribute('tabindex'), '0');
    assert.equal(monNine.getAttribute('tabindex'), '-1');
    grid.node.querySelectorAll('button').find((b) => b.textContent === 'Weekdays 9 to 6').click();
    assert.deepEqual(grid.windows(), [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }]);
    assert.equal(changes, 2);
  } finally {
    dom.restore();
  }
});

async function setup(opts = {}) {
  const dom = installAuthDom({ hash: '#/settings/sites' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...opts });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, caps, api: createOrgApi(request) };
}

const byLabel = (dom, label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const selectOf = (dialog, label) => {
  const l = dialog.querySelectorAll('label').find((x) => x.textContent === label);
  return dialog.querySelector(`#${l.getAttribute('for')}`);
};
const tick = (dialog, label) => {
  const l = dialog.querySelectorAll('label').find((x) => x.children.some((c) => c.textContent === label));
  const box = l.children[0];
  box.checked = true;
  box.dispatch('change');
  return box;
};

async function openRecorderShare(env, label = 'Share Lobby NVR') {
  const page = createSitesPage(env.dom.body, { api: env.api, caps: env.caps });
  await page.enter();
  await settle();
  byLabel(env.dom, label).click();
  await settle(10);
  return lastDialog(env.dom);
}

test('share a recorder: people with access first, inherited ones marked; then a new share with dates and hours', async () => {
  const env = await setup();
  try {
    const dialog = await openRecorderShare(env);
    const text = env.dom.texts(dialog);
    assert.match(text, /Share "Lobby NVR"/);
    assert.match(text, /Ravi Mehta \(ravi@acme.test\) \| Viewer · Only from 203.0.113.0\/24/);
    assert.match(text, /Priya Shah.*from site Main/s);
    assert.match(text, /Managers \(group\).*Recordings from the last 30 days.*from the whole organisation/s);
    assert.ok(byLabel(env.dom, 'Change the access of Ravi Mehta (ravi@acme.test)'));
    assert.equal(byLabel(env.dom, 'Remove the access of Managers (group)'), undefined, 'inherited shares are changed where they were given');

    selectOf(dialog, 'Share with').value = 'user:u3';
    selectOf(dialog, 'What they can do').value = 'r-viewer';
    tick(dialog, 'Only between dates');
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'share-until').value = '2027-03-01T18:00';
    tick(dialog, 'Only at set hours each week');
    dialog.querySelectorAll('button').find((b) => b.textContent === 'Weekdays 9 to 6').click();
    selectOf(dialog, 'Recordings they can watch').value = '7';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/grants');
    assert.deepEqual(post.body.subject, { type: 'user', id: 'u3' });
    assert.deepEqual(post.body.resource, { type: 'recorder', id: 'rec-lobby' });
    assert.equal(post.body.validUntil, new Date('2027-03-01T18:00').toISOString());
    assert.equal(post.body.validFrom, undefined, 'an empty field is not sent');
    assert.deepEqual(post.body.schedule.windows, [{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }]);
    assert.equal(post.body.schedule.tz, 'Asia/Kolkata', 'the site\'s time zone to start with');
    assert.equal(post.body.playbackMaxDays, 7);
    assert.equal('ipAllow' in post.body, false);
    assert.match(env.dom.texts(), /Sharing saved/);
  } finally {
    env.dom.restore();
  }
});

test('share one camera of a recorder; mistakes are said in the dialog before anything is sent', async () => {
  const env = await setup();
  try {
    const dialog = await openRecorderShare(env);
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /Choose who to share with/);
    selectOf(dialog, 'What to share').value = 'cam-lobby-1';
    selectOf(dialog, 'What to share').dispatch('change');
    assert.match(env.dom.texts(dialog), /Ravi Mehta.*from recorder Lobby NVR/s);
    selectOf(dialog, 'Share with').value = 'group:g1';
    selectOf(dialog, 'What they can do').value = 'r-viewer';
    tick(dialog, 'Only at set hours each week');
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /Pick at least one hour/);
    const hours = dialog.querySelectorAll('label').find((x) => x.children.some((c) => c.textContent === 'Only at set hours each week')).children[0];
    hours.checked = false;
    tick(dialog, 'Only from certain networks');
    dialog.querySelector('textarea').value = '198.51.100.0/24\nhome';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.match(env.dom.texts(dialog), /"home" is not an address/);
    assert.equal(env.org.log.some((l) => l.method === 'POST'), false);
    dialog.querySelector('textarea').value = '198.51.100.0/24';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.deepEqual(post.body.resource, { type: 'camera', id: 'cam-lobby-1' });
    assert.deepEqual(post.body.subject, { type: 'group', id: 'g1' });
    assert.deepEqual(post.body.ipAllow, ['198.51.100.0/24']);
    assert.equal('schedule' in post.body, false);
  } finally {
    env.dom.restore();
  }
});

test('share by email with no account: the invitation link is shown to copy', async () => {
  const env = await setup();
  try {
    const dialog = await openRecorderShare(env);
    const who = selectOf(dialog, 'Share with');
    who.value = 'email';
    who.dispatch('change');
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'share-email').value = 'guard@elsewhere.test';
    selectOf(dialog, 'What they can do').value = 'r-viewer';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/share-email');
    assert.equal(post.body.email, 'guard@elsewhere.test');
    assert.deepEqual(post.body.resource, { type: 'recorder', id: 'rec-lobby' });
    const link = lastDialog(env.dom);
    assert.match(env.dom.texts(link), /guard@elsewhere.test has no account yet/);
    assert.equal(link.querySelector('input').value, 'http://nvr.test/#/invite?token=share_invite_token_0123456789');
  } finally {
    env.dom.restore();
  }
});

test('without the plan\'s schedules and IP lists those parts are off and say so; no email choice without sharing outside', async () => {
  const env = await setup({ features: { 'sharing.schedules': false, 'sharing.ipAllowlist': false, 'sharing.crossOrg': false } });
  try {
    const dialog = await openRecorderShare(env);
    const boxes = dialog.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox');
    assert.equal(boxes.length, 3);
    assert.deepEqual(boxes.map((b) => b.disabled), [false, true, true], 'dates are part of sharing itself; hours and networks need the plan');
    assert.equal((env.dom.texts(dialog).match(/Not in your plan/g) ?? []).length, 2);
    const values = selectOf(dialog, 'Share with').querySelectorAll('option').map((o) => o.getAttribute('value'));
    assert.equal(values.includes('email'), false);
    assert.equal(values.some((v) => String(v).startsWith('org:')), false, 'no other organisations without sharing outside');
    assert.equal(env.org.log.some((l) => l.path === 'api/me'), false, 'their organisations are not even read');
  } finally {
    env.dom.restore();
  }
});

test('share with another organisation: only the person\'s own other orgs are offered, with what it means', async () => {
  const env = await setup();
  try {
    const dialog = await openRecorderShare(env);
    const who = selectOf(dialog, 'Share with');
    const group = who.querySelectorAll('optgroup').find((g) => g.getAttribute('label') === 'Other organisations');
    assert.deepEqual(group.querySelectorAll('option').map((o) => [o.getAttribute('value'), o.textContent]), [['org:o2', 'SecureCo']], 'not Acme itself');
    const hint = dialog.querySelectorAll('p').find((p) => /its owners decide/i.test(p.textContent));
    assert.equal(hint.hidden, true);
    who.value = 'org:o2';
    who.dispatch('change');
    assert.equal(hint.hidden, false);
    selectOf(dialog, 'What they can do').value = 'r-viewer';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = env.org.log.find((l) => l.method === 'POST');
    assert.equal(post.path, 'api/orgs/o1/grants');
    assert.deepEqual(post.body.subject, { type: 'org', id: 'o2' });
    assert.deepEqual(post.body.resource, { type: 'recorder', id: 'rec-lobby' });

    const page = createSharingPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    assert.match(env.dom.texts(), /SecureCo \(organisation\)/);
  } finally {
    env.dom.restore();
  }
});

test('no Share without grants.manage or the sharing feature', async () => {
  const env = await setup({ features: { 'sharing.grants': false } });
  try {
    const page = createSitesPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    assert.equal(byLabel(env.dom, 'Share Lobby NVR'), undefined);
    assert.equal(env.dom.texts().includes('Share…'), false);
  } finally {
    env.dom.restore();
  }
});

test('the Sharing page lists every share by place; Change sends the whole set of conditions, Remove takes it away', async () => {
  const env = await setup();
  try {
    assert.deepEqual(groupByResource([{ resource: { type: 'camera', name: 'b' } }, { resource: { type: 'org', name: 'z' } }, { resource: { type: 'site', name: 'a' } }]).map((g) => g.resource.type),
      ['org', 'site', 'camera']);
    const page = createSharingPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    const text = env.dom.texts();
    assert.match(text, /The whole organisation.*Managers \(group\).*Site Main.*Priya Shah.*Weekdays 09:00–18:00 \(Asia\/Kolkata\).*Recorder Lobby NVR.*Ravi Mehta/s);

    byLabel(env.dom, 'Change the access of Managers (group) to the whole organisation').click();
    await settle();
    const dialog = lastDialog(env.dom);
    assert.equal(selectOf(dialog, 'Recordings they can watch').value, '30');
    selectOf(dialog, 'Recordings they can watch').value = '90';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const patch = env.org.log.find((l) => l.method === 'PATCH');
    assert.equal(patch.path, 'api/orgs/o1/grants/gr2');
    assert.deepEqual(patch.body, { roleId: 'r-viewer', validFrom: null, validUntil: null, schedule: null, ipAllow: null, playbackMaxDays: 90, note: 'Shop managers' });
    assert.match(env.dom.texts(), /Recordings from the last 90 days/);

    byLabel(env.dom, 'Remove the access of Ravi Mehta (ravi@acme.test) to recorder Lobby NVR').click();
    await settle();
    lastDialog(env.dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.ok(env.org.log.some((l) => l.method === 'DELETE' && l.path === 'api/orgs/o1/grants/gr3'));
    assert.doesNotMatch(env.dom.texts(), /Ravi Mehta/);
    assert.match(env.dom.texts(), /Access removed/);
  } finally {
    env.dom.restore();
  }
});

test('changing a share keeps its exact times, works on an expired one, and leaves out what the plan no longer has', async () => {
  const env = await setup({ features: { 'sharing.schedules': false, 'sharing.ipAllowlist': false } });
  env.org.state.grants = env.org.state.grants.map((g) => (g.id === 'gr1' ? { ...g, validUntil: '2026-12-01T10:30:45.123Z' } : g));
  try {
    const page = createSharingPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    env.dom.findAll('button').find((b) => /^Change the access of Priya Shah/.test(b.getAttribute('aria-label') ?? '')).click();
    await settle();
    const dialog = lastDialog(env.dom);
    assert.match(env.dom.texts(dialog), /Only at set hours each week.*Kept as it is: your plan no longer lets you change it/s);
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'share-note').value = 'Weekday cover';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const patch = env.org.log.find((l) => l.method === 'PATCH');
    assert.ok(patch, `saved: ${env.dom.texts(dialog)}`);
    assert.deepEqual(patch.body, { roleId: 'r-viewer', validFrom: null, validUntil: '2026-12-01T10:30:45.123Z', playbackMaxDays: null, note: 'Weekday cover' });
    assert.deepEqual(env.org.state.grants.find((g) => g.id === 'gr1').schedule.windows[0].from, '09:00', 'the hours are kept');
  } finally {
    env.dom.restore();
  }
});
