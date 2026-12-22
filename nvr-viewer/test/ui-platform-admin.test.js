import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createPlatformApi } from '../public/js/platform/platform-api.js';
import { createOrgsPage } from '../public/js/platform/orgs-page.js';
import { createPlatformAuditPage } from '../public/js/platform/audit-page.js';
import { PLATFORM_PAGES } from '../public/js/platform/platform-start.js';
import { platformOrgHash } from '../public/js/router.js';
import {
  createIssues, moveSentence, moveTargets, orgAdminError, slugFrom,
} from '../public/js/platform/org-admin-model.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle, fill } from './helpers/auth-dom.js';

const STAFF = ['platform.orgs.read', 'platform.orgs.manage', 'platform.features.manage', 'platform.audit.read'];

test('a short name is made from the name; the form is checked as the server checks it', () => {
  assert.equal(slugFrom('Acme Security (Pune)'), 'acme-security-pune');
  assert.equal(slugFrom('  Café  Über  '), 'cafe-uber');
  assert.equal(slugFrom('x'.repeat(60)).length, 40);
  const ok = { name: 'Acme', slug: 'acme', ownerEmail: 'owner@acme.test', plan: 'pro' };
  assert.deepEqual(createIssues(ok), []);
  assert.deepEqual(createIssues({ ...ok, slug: 'a-' }).map((i) => i.path), ['slug']);
  assert.deepEqual(createIssues({ name: ' ', slug: 'ok-slug', ownerEmail: 'nope', plan: '' }).map((i) => i.path), ['name', 'plan', 'ownerEmail']);
});

test('move targets, the sentence before a move, and refusals in plain words', () => {
  const integrators = [{ id: 'o2', name: 'SecureCo' }, { id: 'o7', name: 'Alpha Installers' }, { id: 'o8', name: 'Gone', status: 'pending_deletion' }];
  assert.deepEqual(moveTargets({ parentOrgId: null }, integrators).map((t) => t.label), ['Alpha Installers', 'SecureCo']);
  assert.deepEqual(moveTargets({ parentOrgId: 'o2' }, integrators).map((t) => t.value), ['', 'o7']);
  assert.match(moveSentence('Acme', 'SecureCo'), /becomes a customer of SecureCo.*turns off for Acme/);
  assert.match(moveSentence('Acme', null), /top-level organisation/);
  assert.equal(orgAdminError({ code: 'LIMIT_REACHED', details: { limit: 2, used: 2 } }, { parentName: 'SecureCo' }),
    'SecureCo already has 2 customer organisations, the most its plan allows.');
  assert.match(orgAdminError({ code: 'NAME_TAKEN' }), /short name/);
  assert.match(orgAdminError({ code: 'PERMISSION_DENIED', message: 'Only staff who cover every org can place an org at the top level.' }), /cover every org/);
});

async function setup({ platformPerms = STAFF, hash = '#/platform' } = {}) {
  const dom = installAuthDom({ hash });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, platformPerms });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createOrgsPage(dom.body, { api: createPlatformApi(request), caps });
  await page.enter();
  await settle(10);
  return { dom, org, page };
}

const button = (dom, text) => dom.findAll('button').find((b) => dom.texts(b).includes(text));
const named = (root, name) => root.querySelectorAll('input, select').find((i) => i.getAttribute('name') === name);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);

test('New organisation is offered only to staff who manage orgs', async () => {
  const { dom } = await setup({ platformPerms: ['platform.orgs.read'] });
  try {
    assert.equal(button(dom, 'New organisation'), undefined);
  } finally {
    dom.restore();
  }
});

test('a new organisation under an integrator: sent as the server takes it, the invitation link shown, then its page', async () => {
  const { dom, org } = await setup();
  try {
    button(dom, 'New organisation').click();
    await settle(10);
    const dialog = lastDialog(dom);
    assert.match(dom.texts(dialog), /New organisation/);
    const kind = named(dialog, 'kind');
    assert.deepEqual(kind.options.map((o) => o.value), ['business', 'personal', 'integrator']);
    const plan = named(dialog, 'plan');
    assert.equal(plan.options.some((o) => o.value === 'internal'), false, 'never the platform\'s own plan');
    fill(named(dialog, 'name'), 'Delta Foods');
    assert.equal(named(dialog, 'slug').value, 'delta-foods');
    plan.value = 'pro';
    const parent = named(dialog, 'parentId');
    assert.deepEqual(parent.options.map((o) => o.textContent), ['No integrator (top level)', 'SecureCo']);
    parent.value = 'o2';
    named(dialog, 'ownerEmail').value = 'owner@delta.test';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    const post = org.log.find((l) => l.method === 'POST' && l.path === 'api/platform/orgs');
    assert.deepEqual(post.body, { name: 'Delta Foods', slug: 'delta-foods', kind: 'business', plan: 'pro', ownerEmail: 'owner@delta.test', parentId: 'o2' });
    const done = lastDialog(dom);
    assert.match(dom.texts(done), /Delta Foods is ready/);
    assert.match(done.querySelector('input').value, /owner_invite_/);
    done.querySelector('form').dispatch('submit');
    await settle(10);
    const made = org.state.platformOrgs.find((o) => o.slug === 'delta-foods');
    assert.equal(made.parentOrgId, 'o2');
    assert.equal(dom.location.hash, platformOrgHash(made.id));
  } finally {
    dom.restore();
  }
});

test('an integrator is always top-level; a taken short name and a bad email show by their fields', async () => {
  const { dom, org } = await setup();
  try {
    button(dom, 'New organisation').click();
    await settle(10);
    const dialog = lastDialog(dom);
    const kind = named(dialog, 'kind');
    kind.value = 'integrator';
    kind.dispatch('change');
    assert.equal(named(dialog, 'parentId').parent.hidden, true, 'no "Customer of" for an integrator');
    fill(named(dialog, 'name'), 'Acme');
    named(dialog, 'ownerEmail').value = 'not-an-email';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(org.log.some((l) => l.path === 'api/platform/orgs' && l.method === 'POST'), false, 'checked before sending');
    assert.equal(named(dialog, 'ownerEmail').getAttribute('aria-invalid'), 'true');
    named(dialog, 'ownerEmail').value = 'owner@acme.test';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(dialog.open, true);
    assert.equal(named(dialog, 'slug').getAttribute('aria-invalid'), 'true');
    assert.match(dom.texts(dialog), /already uses this short name/);
  } finally {
    dom.restore();
  }
});

test('staff who cover only some orgs are told why a top-level org was refused', async () => {
  const { dom, org } = await setup();
  try {
    org.state.staffScope = 'list';
    button(dom, 'New organisation').click();
    await settle(10);
    const dialog = lastDialog(dom);
    fill(named(dialog, 'name'), 'Epsilon Labs');
    named(dialog, 'ownerEmail').value = 'owner@epsilon.test';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Only staff who cover every org/);
  } finally {
    dom.restore();
  }
});

/** Opens an organisation's page from the list. */
async function openOrg(env, name) {
  const link = env.dom.findAll('a').find((a) => a.textContent === name);
  location.hash = link.getAttribute('href');
  await env.page.enter();
  await settle(10);
}

test('Move… puts a business org under an integrator, after saying what changes', async () => {
  const env = await setup();
  const { dom, org } = env;
  try {
    await openOrg(env, 'Acme');
    button(dom, 'Move…').click();
    await settle(10);
    const dialog = lastDialog(dom);
    const to = named(dialog, 'parentId');
    assert.deepEqual(to.options.map((o) => o.textContent), ['SecureCo'], 'a top-level org: integrators only');
    assert.match(dom.texts(dialog), /Acme becomes a customer of SecureCo/);
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Give a reason/);
    named(dialog, 'reason').value = 'Installer took over the account';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.findLast((l) => l.method === 'PATCH').body, { parentId: 'o2', reason: 'Installer took over the account' });
    assert.equal(org.state.platformOrgs.find((o) => o.id === 'o1').parentOrgId, 'o2');
    assert.match(dom.texts(), /Acme is now a customer of SecureCo/);
    assert.match(dom.texts(), /Customer of SecureCo/);
  } finally {
    dom.restore();
  }
});

test('Move… takes a customer back to the top level; integrators and the platform org have no Move', async () => {
  const env = await setup();
  const { dom, org } = env;
  try {
    await openOrg(env, 'Beta Stores');
    button(dom, 'Move…').click();
    await settle(10);
    const dialog = lastDialog(dom);
    assert.equal(named(dialog, 'parentId').value, '', 'top level first');
    named(dialog, 'reason').value = 'Customer left the installer';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.findLast((l) => l.method === 'PATCH').body, { parentId: null, reason: 'Customer left the installer' });
    assert.match(dom.texts(), /Beta Stores is now a top-level organisation/);
    location.hash = '#/platform/orgs/o2';
    await env.page.enter();
    await settle(10);
    assert.equal(button(dom, 'Move…'), undefined, 'an integrator is always top-level');
  } finally {
    dom.restore();
  }
});

test('a full integrator and a narrow staff scope are refused in plain words', async () => {
  const env = await setup();
  const { dom, org } = env;
  try {
    org.state.plans.integrator.values.set('limit.customerOrgs', { enabled: true, limit: 2 });
    await openOrg(env, 'Acme');
    button(dom, 'Move…').click();
    await settle(10);
    const dialog = lastDialog(dom);
    named(dialog, 'reason').value = 'Installer took over';
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /SecureCo already has 2 customer organisations/);
    assert.equal(org.state.platformOrgs.find((o) => o.id === 'o1').parentOrgId, null);
  } finally {
    dom.restore();
  }
});

test('the platform audit log: filters, per page, the organisation of each row, Show more; no download', async () => {
  const tab = PLATFORM_PAGES.find((p) => p.sub === 'audit');
  assert.equal(tab.perm, 'platform.audit.read');
  const dom = installAuthDom({ hash: '#/platform/audit' });
  try {
    const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
    const org = createMockOrgServer({ auth, platformPerms: STAFF });
    const request = createRequest({ fetchImpl: org.fetch });
    const page = createPlatformAuditPage(dom.body, { api: createPlatformApi(request) });
    await page.enter();
    await settle(10);
    const first = org.log.find((l) => l.path === 'api/platform/audit');
    assert.ok(first, 'the platform route');
    assert.match(dom.texts(), /Showing 30 entries/);
    const row = dom.findAll('tr').find((r) => /platform\.org\.create/.test(dom.texts(r)));
    assert.match(dom.texts(row), /Sam Lee.*Platform support.*Beta Stores/s);
    assert.equal(button(dom, 'Download CSV'), undefined);
    const perPage = named(dom.body, 'limit');
    assert.deepEqual(perPage.options.map((o) => o.value), ['50', '100', '200']);
    named(dom.body, 'action').value = 'platform.org';
    dom.body.querySelector('form').dispatch('submit');
    await settle(10);
    const asked = org.log.filter((l) => l.path === 'api/platform/audit').at(-1);
    assert.match(dom.texts(), /Showing 16 entries/);
    assert.ok(asked);
    org.state.platformAudit = [...org.state.platformAudit, ...org.state.platformAudit.map((e) => ({ ...e, id: `${e.id}b` }))];
    named(dom.body, 'action').value = '';
    dom.body.querySelector('form').dispatch('submit');
    await settle(10);
    assert.match(dom.texts(), /Showing 50 entries; there are more/);
    button(dom, 'Show more').click();
    await settle(10);
    assert.match(dom.texts(), /Showing 60 entries\./);
  } finally {
    dom.restore();
  }
});
