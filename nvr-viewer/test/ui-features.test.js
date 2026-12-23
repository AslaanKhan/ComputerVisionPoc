import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createPlatformApi } from '../public/js/platform/platform-api.js';
import { createFeaturesPage } from '../public/js/platform/features-page.js';
import { createOrgsPage } from '../public/js/platform/orgs-page.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createUsagePage, featuresOff, limitLine } from '../public/js/org/usage-page.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const STAFF = ['platform.orgs.read', 'platform.orgs.manage', 'platform.features.manage', 'platform.killSwitch'];

async function setup({ platformPerms = STAFF, features } = {}) {
  const dom = installAuthDom({ hash: '#/platform/features' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, platformPerms, ...(features ? { features } : {}) });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, request, caps, api: createPlatformApi(request) };
}

const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const switchFor = (dom, label) => dom.findAll('input').find((i) => i.getAttribute('aria-label') === label);

async function mountMatrix(opts) {
  const env = await setup(opts);
  const page = createFeaturesPage(env.dom.body, { api: env.api, caps: env.caps });
  await page.enter();
  await settle();
  return env;
}

test('matrix: turning a switch on says first what it turns on with it, then sends confirm', async () => {
  const { dom, org } = await mountMatrix();
  try {
    const input = switchFor(dom, 'Custom layouts in the Free plan');
    assert.equal(input.checked, false);
    input.checked = true;
    input.dispatch('change');
    await settle();
    assert.equal(input.checked, false, 'stays as saved until confirmed');
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /Turning this on also turns on Saved views|Nothing else changes/);
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const puts = org.log.filter((l) => l.method === 'PUT');
    assert.equal(puts[0].path, 'api/platform/plans/free/features/live.customLayouts');
    assert.deepEqual(puts.map((p) => p.body), [{ on: true }], 'nothing else changes, so nothing to confirm');
    assert.equal(org.state.plans.free.values.get('live.customLayouts').enabled, true);
  } finally {
    dom.restore();
  }
});

test('matrix: a repair the server adds is shown before confirm is sent; the cascade shown is confirmed at once', async () => {
  const { dom, org } = await mountMatrix();
  try {
    org.state.plans.free.values.set('recordings.evidence', { enabled: true, limit: null }); // on without Exports
    const input = switchFor(dom, 'Custom layouts in the Free plan');
    input.checked = true;
    input.dispatch('change');
    await settle();
    const first = lastDialog(dom);
    first.querySelector('form').dispatch('submit');
    await settle(10);
    const ask = lastDialog(dom);
    assert.notEqual(ask, first);
    assert.match(dom.texts(ask), /Evidence packs turns off: it is on without .*, which it needs\. Save all of these\?/);
    assert.deepEqual(org.log.filter((l) => l.method === 'PUT').map((p) => p.body), [{ on: true }], 'no confirm before it is seen');
    ask.querySelector('form').dispatch('submit');
    await settle(15);
    assert.deepEqual(org.log.filter((l) => l.method === 'PUT').map((p) => p.body), [{ on: true }, { on: true, confirm: true }]);
    assert.equal(org.state.plans.free.values.get('recordings.evidence').enabled, false);
  } finally {
    dom.restore();
  }
});

test('matrix: turning off a switch others need names them before saving', async () => {
  const { dom, org } = await mountMatrix();
  try {
    const input = switchFor(dom, 'Saved recordings in the Business plan') ?? switchFor(dom, 'Save videos in the Business plan');
    input.checked = false;
    input.dispatch('change');
    await settle();
    assert.match(dom.texts(lastDialog(dom)), /Turning this off also turns off Evidence packs/);
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(org.state.plans.business.values.get('recordings.evidence').enabled, false);
    assert.match(dom.texts(), /Save videos is off in the Business plan, with Evidence packs/);
  } finally {
    dom.restore();
  }
});

test('matrix: platform-only features can be on only in the Internal plan', async () => {
  const { dom } = await mountMatrix();
  try {
    assert.equal(switchFor(dom, 'AI lab in the Pro plan')?.disabled ?? switchFor(dom, 'AI Lab in the Pro plan').disabled, true);
  } finally {
    dom.restore();
  }
});

// Review item 15: a plan limit can be set back to Off (none allowed), not only to a number or no limit.
test('matrix: a plan limit can be set to Off, and back to a number', async () => {
  const { dom, org } = await mountMatrix();
  const limitButton = () => dom.findAll('button').find((b) => /^Recorders in Pro: /.test(b.getAttribute('aria-label') ?? ''));
  const choose = (label) => dom.findAll('label').find((l) => dom.texts(l).startsWith(label) && l.querySelector('[type="radio"]'))
    ?.querySelector('[type="radio"]');
  // As a browser does: one radio of a group checked at a time.
  const pick = (label) => {
    const input = choose(label);
    dom.findAll('[type="radio"]').filter((r) => r.getAttribute('name') === input.getAttribute('name')).forEach((r) => { r.checked = false; });
    input.checked = true;
    input.dispatch('change');
  };
  try {
    limitButton().click();
    await settle();
    pick('Off');
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    let puts = org.log.filter((l) => l.method === 'PUT');
    assert.equal(puts.at(-1).path, 'api/platform/plans/pro/features/limit.recorders');
    assert.deepEqual(puts.at(-1).body, { on: false });
    assert.deepEqual(org.state.plans.pro.values.get('limit.recorders'), { enabled: false, limit: null });
    assert.match(limitButton().textContent, /^Off$/);

    limitButton().click();
    await settle();
    assert.equal(choose('Off').checked, true, 'the dialog opens on what is saved');
    pick('A number');
    lastDialog(dom).querySelector('[name="limit"]').value = '7';
    lastDialog(dom).querySelector('form').dispatch('submit');
    await settle(10);
    puts = org.log.filter((l) => l.method === 'PUT');
    assert.deepEqual(puts.at(-1).body, { limit: 7 });
    assert.deepEqual(org.state.plans.pro.values.get('limit.recorders'), { enabled: true, limit: 7 });
  } finally {
    dom.restore();
  }
});

test('kill switch: asks for a reason, names what goes off with it', async () => {
  const { dom, org } = await mountMatrix();
  try {
    dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'Switch off Save videos for everyone').click();
    await settle();
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /Turning this off also turns off Evidence packs/);
    const reason = dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'reason');
    assert.equal(reason.getAttribute('maxlength'), '500', 'as the server allows (review item 16)');
    reason.value = 'Export bug in 2.3';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'PUT').body, { enabled: false, reason: 'Export bug in 2.3' });
    assert.match(dom.texts(), /Off for everyone/);
  } finally {
    dom.restore();
  }
});

test('without platform.features.manage the matrix is read-only', async () => {
  const { dom } = await mountMatrix({ platformPerms: ['platform.orgs.read'] });
  try {
    assert.equal(switchFor(dom, 'Live video in the Free plan').disabled, true);
    assert.equal(dom.findAll('button').some((b) => /Switch off/.test(b.textContent ?? '')), false);
  } finally {
    dom.restore();
  }
});

/** Opens an organisation from the list as the browser would: its link, then its own address. */
async function openFromList(env, page, name) {
  const link = env.dom.findAll('a').find((a) => a.textContent === name);
  link.click();
  location.hash = link.getAttribute('href');
  await page.enter();
}

async function openOverride(orgName, featureName) {
  const env = await setup();
  const page = createOrgsPage(env.dom.body, { api: env.api, caps: env.caps });
  await page.enter();
  await settle();
  await openFromList(env, page, orgName);
  await settle(10);
  env.dom.findAll('button').find((b) => b.getAttribute('aria-label') === `Change ${featureName} for ${orgName}`).click();
  await settle();
  return { ...env, dialog: lastDialog(env.dom) };
}

test('override: a switch the integrator lacks is explained', async () => {
  const env = await setup();
  try {
    await env.api.setOverride('o2', 'live.views', { on: false, reason: 'Testing the ceiling', confirm: true });
    const page = createOrgsPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    await openFromList(env, page, 'Beta Stores');
    await settle(10);
    env.dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'Change Saved views for Beta Stores').click();
    await settle();
    assert.match(env.dom.texts(lastDialog(env.dom)), /Saved views is off for this organisation's integrator, so it can't be on here/);
  } finally {
    env.dom.restore();
  }
});

test('override: a dependency blocked by a kill switch says why and keeps the dialog open', async () => {
  const env = await setup();
  try {
    await env.api.setKillSwitch('live.views', { enabled: false, reason: 'Views bug' });
    const page = createOrgsPage(env.dom.body, { api: env.api, caps: env.caps });
    await page.enter();
    await settle();
    await openFromList(env, page, 'Acme');
    await settle(10);
    env.dom.findAll('button').find((b) => b.getAttribute('aria-label') === 'Change Custom layouts for Acme').click();
    await settle();
    const dialog = lastDialog(env.dom);
    const on = dialog.querySelectorAll('input').find((i) => i.value === 'on');
    on.checked = true;
    on.dispatch('change');
    assert.match(env.dom.texts(dialog), /Custom layouts needs Saved views\. Saved views is switched off for everyone by a kill switch/);
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'reason').value = 'Customer asked';
    const before = env.org.log.length;
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.equal(dialog.open, true);
    assert.equal(env.org.log.slice(before).some((l) => l.method === 'PUT'), false);
  } finally {
    env.dom.restore();
  }
});

test('override: turning a switch on for one org saves it with its dependencies', async () => {
  const { dom, org, dialog } = await openOverride('Acme', 'Two-way talk');
  try {
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'reason').value = 'Pilot';
    const on = dialog.querySelectorAll('input').find((i) => i.value === 'on');
    const off = dialog.querySelectorAll('input').find((i) => i.value === 'off');
    on.checked = !on.checked;
    off.checked = !on.checked;
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const put = org.log.filter((l) => l.method === 'PUT' && l.path.includes('/overrides/')).at(-1);
    assert.equal(put.path, 'api/platform/orgs/o1/overrides/live.talk');
    assert.equal(put.body.reason, 'Pilot');
    assert.equal(put.body.confirm, undefined, 'nothing else changes with it, so there is nothing to confirm');
    assert.match(dom.texts(), /Two-way talk is changed for Acme/);
  } finally {
    dom.restore();
  }
});

test('override: "Use the plan\'s value instead" removes it (204, no body) and the page says so', async () => {
  const { dom, org, dialog } = await openOverride('Beta Stores', 'Save videos');
  try {
    dialog.querySelectorAll('button').find((b) => b.textContent === 'Use the plan\'s value instead').click();
    await settle();
    lastDialog(dom).querySelector('form').dispatch('submit'); // the confirm: Remove override
    await settle(15);
    const removal = org.log.filter((l) => l.method === 'DELETE').at(-1);
    assert.equal(removal.path, 'api/platform/orgs/o3/overrides/recordings.export');
    assert.deepEqual(org.state.overrides.o3, []);
    assert.equal(dialog.open, false);
    assert.match(dom.texts(), /Save videos is changed for Beta Stores/);
  } finally {
    dom.restore();
  }
});

test('usage: limits and what the plan lacks, in plain words', async () => {
  assert.equal(limitLine({ max: 25, used: 3 }, 'count'), '3 of 25');
  assert.equal(limitLine({ max: null }, 'count'), 'No limit');
  assert.equal(limitLine({ max: 100 }, 'gb'), 'Up to 100 GB');
  const byKey = new Map([['live.talk', { key: 'live.talk', name: 'Two-way talk', kind: 'switch' }], ['api.keys', { key: 'api.keys', name: 'API keys', kind: 'switch' }]]);
  assert.deepEqual(featuresOff({ features: { 'live.talk': false, 'api.keys': false }, featureWhyOff: { 'api.keys': 'PARENT_CEILING' } }, byKey), [
    { reason: 'Not in your plan', names: ['Two-way talk'] }, { reason: 'Not included by your integrator', names: ['API keys'] },
  ]);
  const env = await setup({ platformPerms: [] });
  try {
    const page = createUsagePage(env.dom.body, { api: createOrgApi(env.request), caps: env.caps });
    await page.enter();
    await settle();
    const text = env.dom.texts();
    assert.match(text, /Acme is on the Business plan/);
    assert.match(text, /Members.*3 of 25/s);
    assert.match(text, /Not in your plan.*Two-way talk/s);
    env.org.state.usageFails = true;
    await page.enter();
    await settle();
    assert.match(env.dom.texts(), /How much you use couldn't be read.*Up to 25/s, 'the limits still show');
  } finally {
    env.dom.restore();
  }
});
