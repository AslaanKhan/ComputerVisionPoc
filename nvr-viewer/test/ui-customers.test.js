// An integrator's Customers page (#/settings/customers, spec §6a, §12.9): the list with health and usage,
// New customer…, Features… within the integrator's own plan, and Open… (read-only), against the org mock's
// customer routes (mock-org-customers.js, shaped as src/web/integrator-routes.js answers).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createCustomersPage } from '../public/js/org/customers-page.js';
import { abovePlanWords, customerRoom, customerRows, healthWords, totalsWords } from '../public/js/org/customers-model.js';
import { ceilingOf, ceilingWords, customerFeatures, overrideErrorMessage } from '../public/js/org/customer-dialogs.js';
import { SETTINGS_PAGES } from '../public/js/org/settings-pages.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { integratorCaps } from './helpers/mock-org-customers.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');

async function mount({ orgPerms, customerMax } = {}) {
  const dom = installAuthDom({ hash: '#/settings/customers' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...(orgPerms ? { orgPerms } : {}) });
  org.state.activeOrg = 'o2'; // SecureCo, the integrator
  if (customerMax !== undefined) org.state.customerMax = customerMax;
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const restarts = [];
  const page = createCustomersPage(dom.body, { api: createOrgApi(request), caps, now: () => NOW, restart: () => restarts.push('restart') });
  await page.enter();
  await settle(10);
  return { dom, org, restarts };
}

const button = (dom, label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label || dom.texts(b).trim() === label);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const submit = async (dialog, n = 15) => { dialog.querySelector('form').dispatch('submit'); await settle(n); };
const named = (dialog, name) => dialog.querySelector(`[name="${name}"]`);

test('customer words: rows joined with the fleet, health, totals, room and a plan above one\'s own', () => {
  const rows = customerRows([{ org: { id: 'a', name: 'Beta' }, usage: { recorders: 1 } }, { org: { id: 'b', name: 'Acme' } }],
    { items: [{ org: { id: 'a' }, recorders: 1, health: { recorders: 1, online: 1, offline: 0, cameras: 4, lastSeenAt: null } },
      { org: { id: 'c', name: 'New one' }, recorders: 0, health: null }] });
  assert.deepEqual(rows.map((r) => r.org.name), ['Acme', 'Beta', 'New one'], 'by name; one the fleet alone knows is kept');
  assert.equal(healthWords(rows[1]).text, 'Online');
  assert.equal(healthWords(rows[0]).text, 'Health isn\'t in their plan');
  assert.equal(healthWords({ org: { status: 'suspended' }, healthKnown: true }).text, 'Suspended');
  assert.equal(healthWords({ org: {}, health: { recorders: 3, online: 1, offline: 2 }, healthKnown: true }).text, '2 of 3 offline');
  assert.deepEqual(totalsWords({ orgs: 2, recorders: 3, online: null, offline: null, cameras: 16 }).map((t) => t.value), ['2', '3', '—', '—', '16']);
  assert.deepEqual(customerRoom({ limits: { 'limit.customerOrgs': { max: 2 } } }, 2), { full: true, max: 2 });
  assert.deepEqual(customerRoom({ limits: {} }, 9), { full: false, max: null });
  assert.equal(abovePlanWords({ code: 'ABOVE_PARENT', details: { limits: [{ key: 'limit.recorders', name: 'Recorders', plan: null, yours: 25 }] } }),
    'That plan gives more than your own plan has (Recorders: no limit in that plan, 25 in yours). Choose a smaller plan, or ask us to raise your limits.');
  assert.equal(abovePlanWords({ code: 'NAME_TAKEN' }), null);
});

test('what an integrator may give: its own switches and limits bound the choice', () => {
  const doc = integratorCaps();
  assert.deepEqual(ceilingOf(doc, { key: 'limit.recorders', kind: 'limit' }), { allowed: true, max: 25 });
  assert.equal(ceilingOf(doc, { key: 'ai.lab', kind: 'switch' }).allowed, false);
  assert.match(ceilingWords(doc, { key: 'limit.recorders', kind: 'limit', unit: null }), /Your own plan's limit: 25/);
  const offered = customerFeatures([{ key: 'integrator.customers' }, { key: 'limit.customerOrgs' }, { key: 'live.talk' }]);
  assert.deepEqual(offered.map((f) => f.key), ['live.talk'], 'a customer is never an integrator itself');
  assert.equal(overrideErrorMessage(new Map(), 'limit.recorders', { code: 'ABOVE_PARENT' }), 'That is more than your own plan has.');
});

test('the Customers tab needs customers.manage and the integrator feature', () => {
  const tab = SETTINGS_PAGES.find((p) => p.sub === 'customers');
  assert.equal(tab.label, 'Customers');
  assert.equal(tab.perm, 'customers.manage');
  assert.equal(tab.cap, 'integrator.customers');
});

test('the list: each customer with its plan, health and usage, and the fleet\'s totals', async () => {
  const { dom, org } = await mount();
  try {
    const text = dom.texts();
    assert.match(text, /Acme \| Business plan · 2 recorders · 12 cameras · 6 members \| 1 of 2 offline/);
    assert.match(text, /Beta Stores \| Pro plan · 1 recorder · 4 cameras · 2 members \| Online/);
    assert.match(text, /Cameras last seen/);
    const totals = dom.find('.org-totals');
    assert.match(dom.texts(totals), /2 \| Customers \| 3 \| Recorders \| 2 \| Online \| 1 \| Offline \| 16 \| Cameras/);
    assert.ok(button(dom, 'Open Beta Stores') && button(dom, 'Features of Beta Stores'));
    assert.ok(org.log.some((l) => l.path === 'api/orgs/o2/fleet'));
  } finally {
    dom.restore();
  }
});

test('without health.view the fleet is not asked for: the list shows usage and no health', async () => {
  const { dom, org } = await mount({ orgPerms: ['customers.manage', 'members.read'] });
  try {
    assert.equal(org.log.some((l) => l.path.endsWith('/fleet')), false);
    assert.match(dom.texts(), /Beta Stores \| Pro plan · 1 recorder · 4 cameras · 2 members \| —/);
    assert.equal(dom.find('.org-totals'), null);
  } finally {
    dom.restore();
  }
});

test('New customer: sent as the server takes it, the Owner\'s link shown once, then listed', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'New customer').click();
    await settle();
    const dialog = lastDialog(dom);
    named(dialog, 'name').value = 'Gamma Cafe';
    named(dialog, 'name').dispatch('input');
    assert.equal(named(dialog, 'slug').value, 'gamma-cafe', 'the short name follows the name');
    named(dialog, 'plan').value = 'pro';
    named(dialog, 'ownerEmail').value = 'owner@gamma.test';
    await submit(dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'POST' && l.path === 'api/orgs/o2/children').body,
      { name: 'Gamma Cafe', slug: 'gamma-cafe', kind: 'business', plan: 'pro', ownerEmail: 'owner@gamma.test' });
    const shown = lastDialog(dom);
    assert.match(dom.texts(shown), /Send this link to owner@gamma\.test/);
    assert.ok(dom.findAll('input').some((i) => String(i.value).includes('owner_invite_')), 'the invitation link to copy');
    shown.close('');
    await settle(15);
    assert.match(dom.texts(), /Gamma Cafe is created/);
    assert.match(dom.texts(), /Gamma Cafe \| Pro plan/);
  } finally {
    dom.restore();
  }
});

test('New customer on a plan above one\'s own: each limit named, under Plan, nothing made', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'New customer').click();
    await settle();
    const dialog = lastDialog(dom);
    named(dialog, 'name').value = 'Big Corp';
    named(dialog, 'name').dispatch('input');
    named(dialog, 'plan').value = 'enterprise';
    named(dialog, 'ownerEmail').value = 'boss@big.test';
    await submit(dialog);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /That plan gives more than your own plan has \(Recorders: no limit in that plan, 25 in yours;/);
    assert.equal(dialog.querySelector('.field-issue')?.textContent, 'More than your own plan has.');
    assert.equal(named(dialog, 'plan').getAttribute('aria-invalid'), 'true');
    assert.deepEqual(org.state.customerIds, ['o1', 'o3']);
  } finally {
    dom.restore();
  }
});

test('at the plan\'s number of customers New customer is off and says why', async () => {
  const { dom } = await mount({ customerMax: 2 });
  try {
    assert.equal(button(dom, 'New customer').getAttribute('disabled'), '');
    assert.match(dom.texts(), /You have 2 customers, the most your plan allows/);
  } finally {
    dom.restore();
  }
});

test('Features…: a switch turned off for one customer is sent with its reason', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'Features of Beta Stores').click();
    await settle(10);
    const dialog = lastDialog(dom);
    named(dialog, 'feature').value = 'live.talk';
    named(dialog, 'feature').dispatch('change');
    const [on, off] = dialog.querySelectorAll('input').filter((i) => i.getAttribute('name') === 'cust-onoff');
    on.checked = false;
    off.checked = true;
    named(dialog, 'reason').value = 'Not needed at this shop';
    await submit(dialog);
    const put = org.log.find((l) => l.method === 'PUT');
    assert.equal(put.path, 'api/orgs/o2/children/o3/overrides/live.talk');
    assert.deepEqual(put.body, { on: false, reason: 'Not needed at this shop' });
    assert.match(dom.texts(), /Two-way talk is changed for Beta Stores/);
  } finally {
    dom.restore();
  }
});

test('Features…: a limit above one\'s own is caught before sending', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'Features of Beta Stores').click();
    await settle(10);
    const dialog = lastDialog(dom);
    named(dialog, 'feature').value = 'limit.recorders';
    named(dialog, 'feature').dispatch('change');
    assert.equal(named(dialog, 'limit').value, '25', 'starts at the integrator\'s own limit');
    named(dialog, 'limit').value = '40';
    named(dialog, 'reason').value = 'Second branch';
    await submit(dialog);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /At most 25, your own plan's limit/);
    assert.equal(org.log.some((l) => l.method === 'PUT'), false);
    named(dialog, 'limit').value = '8';
    await submit(dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'PUT').body, { limit: 8, reason: 'Second branch' });
  } finally {
    dom.restore();
  }
});

test('Features…: giving back the plan\'s value removes one\'s change (204); with none, says so', async () => {
  const { dom, org } = await mount();
  try {
    org.state.childOverrides.o3 = [{ featureKey: 'live.talk', enabled: false, limit: null, reason: 'x', expiresAt: null }];
    button(dom, 'Features of Beta Stores').click();
    await settle(10);
    let dialog = lastDialog(dom);
    named(dialog, 'feature').value = 'live.talk';
    named(dialog, 'feature').dispatch('change');
    button(dom, 'Give back their plan\'s value').click();
    await settle();
    await submit(lastDialog(dom)); // the confirm: Undo my change
    assert.equal(org.log.filter((l) => l.method === 'DELETE').at(-1).path, 'api/orgs/o2/children/o3/overrides/live.talk');
    assert.deepEqual(org.state.childOverrides.o3, []);
    assert.equal(dialog.open, false);
    assert.match(dom.texts(), /Two-way talk for Beta Stores follows their plan again/);

    button(dom, 'Features of Beta Stores').click();
    await settle(10);
    dialog = lastDialog(dom);
    named(dialog, 'feature').value = 'live.talk';
    named(dialog, 'feature').dispatch('change');
    button(dom, 'Give back their plan\'s value').click();
    await settle();
    await submit(lastDialog(dom));
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /There was no change of yours on this feature to undo/);
  } finally {
    dom.restore();
  }
});

test('Open…: a reason and a time limit, sent to the enter route; the app starts again inside', async () => {
  const { dom, org, restarts } = await mount();
  try {
    button(dom, 'Open Beta Stores').click();
    await settle();
    const dialog = lastDialog(dom);
    named(dialog, 'enter-reason').value = 'Their recorder went offline';
    await submit(dialog);
    const sent = org.log.find((l) => l.path === 'api/orgs/o2/children/o3/enter');
    assert.equal(sent.body.reason, 'Their recorder went offline');
    assert.deepEqual(restarts, ['restart']);
  } finally {
    dom.restore();
  }
});
