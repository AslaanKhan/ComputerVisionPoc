import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createPlatformApi } from '../public/js/platform/platform-api.js';
import { isStaff, platformPageOf, startPlatform } from '../public/js/platform/platform-start.js';
import { createOrgsPage, orgTree, usageLine } from '../public/js/platform/orgs-page.js';
import { isItemHash, parseRoute, platformOrgHash, platformOrgOf } from '../public/js/router.js';
import {
  alsoChanges, blockSentence, catalogueMap, effectSentence, firstBlock, limitText, needsSentence, reachable, sourceText, valueText,
} from '../public/js/platform/feature-effects.js';
import { FEATURES, FEATURE_KEYS } from '../src/features/catalogue.js';
import { toggleEffects } from '../src/features/dependencies.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';
import { FakeElement } from './helpers/fake-dom.js';

const BY_KEY = catalogueMap(FEATURE_KEYS.map((k) => FEATURES[k]));
const STAFF = ['platform.orgs.read', 'platform.orgs.manage', 'platform.features.manage', 'platform.killSwitch'];

test('the browser works out the same dependent switches as the server', () => {
  for (const key of FEATURE_KEYS) {
    const server = toggleEffects(key);
    assert.deepEqual(reachable(BY_KEY, key, 'requires'), [...server.onAlsoTurnsOn], key);
    assert.deepEqual(reachable(BY_KEY, key, 'requiredBy'), [...server.offAlsoTurnsOff], key);
  }
});

test('dependent switches are said before the click, only for those that change', () => {
  const on = new Set(['live.view']);
  const changes = alsoChanges(BY_KEY, (k) => on.has(k), 'live.customLayouts', true);
  assert.deepEqual(changes, ['live.views']);
  assert.equal(effectSentence(BY_KEY, changes, true), 'Turning this on also turns on Saved views.');
  const offChanges = alsoChanges(BY_KEY, () => true, 'live.views', false);
  assert.ok(offChanges.includes('live.customLayouts'));
  assert.match(effectSentence(BY_KEY, offChanges, false), /^Turning this off also turns off Custom layouts/);
  assert.equal(effectSentence(BY_KEY, [], true), '');
  assert.match(needsSentence(BY_KEY, 'live.customLayouts'), /^Needs Saved views\./);
});

test('a blocked dependency is explained', () => {
  const block = firstBlock(BY_KEY, 'live.customLayouts', (k) => (k === 'live.views' ? 'killswitch' : null));
  assert.deepEqual(block, { blocker: 'live.views', blockedBy: 'killswitch' });
  assert.equal(blockSentence(BY_KEY, 'live.customLayouts', 'live.views', 'killswitch'),
    'Custom layouts needs Saved views. Saved views is switched off for everyone by a kill switch.');
  assert.match(blockSentence(BY_KEY, 'ai.lab', 'ai.lab', 'platformOnly'), /only for the platform organisation/);
  assert.equal(firstBlock(BY_KEY, 'live.view', () => null), null);
});

test('values and sources in plain words', () => {
  assert.equal(limitText(null, 'count'), 'Unlimited');
  assert.equal(limitText(100, 'gb'), '100 GB');
  assert.equal(valueText(FEATURES['limit.members'], { enabled: true, limit: 25 }), '25');
  assert.equal(valueText(FEATURES['live.view'], { enabled: false }), 'Off');
  assert.equal(sourceText(BY_KEY, { source: 'requires', requires: 'live.views' }), 'Needs Saved views');
  assert.equal(sourceText(BY_KEY, { source: 'parent' }), 'Integrator');
});

test('the org tree puts customers under their integrator', () => {
  const tree = orgTree([
    { id: 'c', name: 'Beta', parentOrgId: 'i' }, { id: 'i', name: 'SecureCo' }, { id: 'a', name: 'Acme' }, { id: 'x', name: 'Orphan', parentOrgId: 'gone' },
  ]);
  assert.deepEqual(tree.map((t) => [t.org.name, t.children.map((c) => c.name)]), [['Acme', []], ['Orphan', []], ['SecureCo', ['Beta']]]);
  assert.equal(usageLine({ kind: 'integrator', usage: { recorders: 1, cameras: 4, members: 3, customerOrgs: 2 } }), '1 recorder · 4 cameras · 3 members · 2 customers');
});

test('console addresses and who is staff', () => {
  assert.equal(platformPageOf('#/platform'), '');
  assert.equal(platformPageOf('#/platform/nope'), '');
  assert.equal(platformPageOf('#/settings'), null);
  assert.equal(isStaff({ platformPerms: [] }), false);
  assert.equal(isStaff({ platformPerms: ['platform.orgs.read'] }), true);
});

async function setup({ platformPerms = STAFF, hash = '#/platform' } = {}) {
  const dom = installAuthDom({ hash });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, platformPerms });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  return { dom, org, request, caps };
}

test('a customer gets no Platform entry and no console', async () => {
  const { dom, caps, request } = await setup({ platformPerms: [] });
  try {
    const end = new FakeElement('ul');
    end.classList.add('app-nav-end');
    dom.body.append(end, Object.assign(new FakeElement('section'), {}));
    assert.equal(startPlatform({ caps, request }), null);
    assert.equal(dom.body.querySelector('#nav-platform'), null);
  } finally {
    dom.restore();
  }
});

test('staff get the Platform entry and the organisations tree', async () => {
  const { dom, caps, request } = await setup();
  try {
    const end = new FakeElement('ul');
    end.classList.add('app-nav-end');
    const section = new FakeElement('section');
    section.setAttribute('id', 'section-platform');
    dom.body.append(end, section);
    const console = startPlatform({ caps, request, loadPage: async () => createOrgsPage });
    await console.show();
    await settle(5);
    assert.ok(dom.body.querySelector('#nav-platform'));
    const text = dom.texts(section);
    assert.match(text, /SecureCo/);
    assert.match(text, /Beta Stores/);
    assert.match(text, /Suspended/);
    const customers = section.querySelectorAll('ul').find((u) => u.getAttribute('aria-label') === 'Customers of SecureCo');
    assert.match(dom.texts(customers), /Beta Stores.*Gamma Retail/s);
  } finally {
    dom.restore();
  }
});

async function openOrg(name, opts) {
  const env = await setup(opts);
  const page = createOrgsPage(env.dom.body, { api: createPlatformApi(env.request), caps: env.caps });
  await page.enter();
  await settle();
  const link = env.dom.findAll('a').find((a) => a.textContent === name);
  link.click();
  location.hash = link.getAttribute('href'); // what the browser does; the console then enters the page again
  await page.enter();
  await settle(10);
  return { ...env, page };
}

test('each organisation has its own console address, kept by the app and opened directly', async () => {
  assert.equal(platformOrgOf('#/platform/orgs/0193f3a0-1111-7000-8000-000000000001'), '0193f3a0-1111-7000-8000-000000000001');
  assert.equal(platformOrgOf('#/platform/orgs/'), null);
  assert.equal(platformOrgOf('#/platform/orgs/a/b'), null);
  assert.equal(platformOrgOf('#/platform/orgs/<x>'), null);
  assert.equal(isItemHash(platformOrgHash('o3')), true);
  assert.equal(isItemHash('#/settings/members'), false);
  assert.deepEqual(parseRoute('#/platform/orgs/o3'), { section: 'platform', sub: 'orgs' });
  assert.equal(platformPageOf('#/platform/orgs/o3'), '', 'the Organisations tab');

  const env = await setup({ hash: '#/platform/orgs/o3' });
  try {
    const page = createOrgsPage(env.dom.body, { api: createPlatformApi(env.request), caps: env.caps });
    await page.enter();
    await settle(10);
    assert.match(env.dom.texts(), /Beta Stores/);
    assert.match(env.dom.texts(), /Customer of SecureCo/, 'the integrator\'s name is asked for when the list was not seen');
    env.dom.findAll('button').find((b) => /Organisations/.test(env.dom.texts(b))).click();
    assert.equal(location.hash, '#/platform');
    await page.enter();
    await settle(10);
    assert.match(env.dom.texts(), /Gamma Retail/, 'the list');
  } finally {
    env.dom.restore();
  }
});

test('an org page shows plan, override, effective value and source', async () => {
  const { dom } = await openOrg('Beta Stores');
  try {
    const row = dom.findAll('tr').find((r) => /recordings\.export/.test(dom.texts(r)));
    assert.match(dom.texts(row), /Save videos.*On until 31 Jan.*On.*Override/s);
    const hd = dom.findAll('tr').find((r) => /live\.hd\b/.test(dom.texts(r)));
    assert.match(dom.texts(hd), /On/);
    assert.match(dom.texts(), /Pro plan/);
    assert.match(dom.texts(), /Recorders/);
  } finally {
    dom.restore();
  }
});

test('change plan asks for a reason and sends it', async () => {
  const { dom, org } = await openOrg('Acme');
  try {
    dom.findAll('button').find((b) => b.textContent === 'Change plan…').click();
    await settle();
    const dialog = dom.findAll('dialog').at(-1);
    const select = dialog.querySelector('select');
    assert.equal(select.options.some((o) => o.value === 'internal'), false);
    select.value = 'enterprise';
    dialog.querySelector('form').dispatch('submit');
    await settle(5);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Give a reason/);
    dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'reason').value = 'Signed the enterprise deal';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'PATCH').body, { plan: 'enterprise', reason: 'Signed the enterprise deal' });
    assert.match(dom.texts(), /Acme is now on the Enterprise plan/);
  } finally {
    dom.restore();
  }
});

test('the platform org itself has no plan or suspend actions', async () => {
  const { dom } = await openOrg('NVR Platform');
  try {
    assert.equal(dom.findAll('button').some((b) => b.textContent === 'Change plan…'), false);
  } finally {
    dom.restore();
  }
});

test('View as… on an org lists its people by name from the flat members list, the caller left out', async () => {
  const env = await openOrg('Acme', { platformPerms: [...STAFF, 'platform.impersonate'] });
  try {
    env.dom.findAll('button').find((b) => b.textContent === 'View as…').click();
    await settle(10);
    const dialog = env.dom.findAll('dialog').at(-1);
    const [person] = dialog.querySelectorAll('select');
    assert.deepEqual(person.options.map((o) => o.value), ['u2', 'u3']);
    assert.match(person.options[0].textContent, /^Ravi Mehta \(ravi@acme\.test\)$/);
    dialog.close('');
  } finally {
    env.dom.restore();
  }
});

test('an org being deleted offers Restore, not Suspend; a live one offers Delete and, for Super Admins, Break glass', async () => {
  const perms = [...STAFF, 'platform.orgs.delete', 'platform.orgs.enter', 'platform.breakGlass'];
  const labels = (dom) => dom.findAll('button').map((b) => b.textContent);
  const live = await openOrg('Acme', { platformPerms: perms });
  try {
    const shown = labels(live.dom);
    for (const label of ['Suspend…', 'Delete…']) assert.ok(shown.includes(label), label);
    assert.equal(shown.includes('Break glass…'), false, 'only for an org that requires approval');
    assert.equal(shown.includes('Restore…'), false);
  } finally {
    live.dom.restore();
  }
  const guarded = await setup({ platformPerms: perms });
  try {
    guarded.org.state.platformOrgs = guarded.org.state.platformOrgs.map((o) => (o.id === 'o1' ? { ...o, security: { supportApprovalRequired: true } } : o));
    const page = createOrgsPage(guarded.dom.body, { api: createPlatformApi(guarded.request), caps: guarded.caps });
    location.hash = platformOrgHash('o1');
    await page.enter();
    await settle(10);
    assert.ok(labels(guarded.dom).includes('Break glass…'));
  } finally {
    guarded.dom.restore();
  }
  const env = await setup({ platformPerms: perms });
  try {
    env.org.state.platformOrgs = env.org.state.platformOrgs.map((o) => (o.id === 'o1' ? { ...o, status: 'pending_deletion', deletionDueAt: '2027-01-21T10:00:00.000Z' } : o));
    const page = createOrgsPage(env.dom.body, { api: createPlatformApi(env.request), caps: env.caps });
    location.hash = platformOrgHash('o1');
    await page.enter();
    await settle(10);
    const shown = labels(env.dom);
    assert.ok(shown.includes('Restore…'));
    for (const label of ['Suspend…', 'Delete…', 'Break glass…', 'Change plan…']) assert.equal(shown.includes(label), false, label);
    assert.match(env.dom.texts(env.dom.body), /Being deleted on/);
  } finally {
    env.dom.restore();
  }
});

test('a deleted organisation leaves the list as soon as one is back on it, and waits under "Deleted"', async () => {
  const env = await openOrg('Acme');
  try {
    const { dom, org, page } = env;
    org.state.platformOrgs = org.state.platformOrgs.map((o) => (o.id === 'o1' ? { ...o, status: 'pending_deletion', deletionDueAt: '2027-01-21T10:00:00.000Z' } : o));
    const back = async () => { location.hash = '#/platform'; await page.enter(); await settle(10); };
    const fold = () => dom.findAll('details').find((d) => /^Deleted \(/.test(dom.texts(d)));
    const inList = () => dom.findAll('a').filter((a) => a.textContent === 'Acme' && !fold()?.contains(a)).length;
    await back();
    assert.equal(inList(), 0, 'not among the live ones');
    assert.match(dom.texts(fold()), /Deleted \(1\).*Acme.*Erased on 21 Jan/s);

    org.state.platformOrgs = org.state.platformOrgs.map((o) => (o.id === 'o1' ? { ...o, status: 'active', deletionDueAt: null } : o));
    location.hash = platformOrgHash('o1');
    await page.enter();
    await settle(10);
    await back();
    assert.equal(inList(), 1, 'restored: back in the list');
    assert.equal(fold(), undefined);
  } finally {
    env.dom.restore();
  }
});
