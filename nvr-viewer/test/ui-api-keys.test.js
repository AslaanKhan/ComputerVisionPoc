import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { KEY_EXCLUDED, createApiKeysPage, keyLine, keyScopes } from '../public/js/org/api-keys-page.js';
import { SETTINGS_PAGES } from '../public/js/org/settings-pages.js';
import { API_KEY_EXCLUDED_PERMS, apiKeyMayHold } from '../src/policy/rights.js';
import { PERMISSION_KEYS } from '../src/policy/permissions.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { PERMISSIONS, createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle, fill } from './helpers/auth-dom.js';

test('the browser offers a key exactly the permissions the server lets a key hold', () => {
  assert.deepEqual([...KEY_EXCLUDED].sort(), [...API_KEY_EXCLUDED_PERMS].sort());
  const offered = keyScopes(PERMISSIONS.map((p) => ({ ...p, entitled: true })), () => true).map((p) => p.key);
  for (const p of PERMISSIONS) assert.equal(offered.includes(p.key), apiKeyMayHold(p.key), p.key);
  assert.ok(PERMISSION_KEYS.length > 0);
  assert.deepEqual(keyScopes([{ key: 'live.view' }, { key: 'playback.view' }], (k) => k === 'live.view').map((p) => p.key), ['live.view'], 'only what the maker holds');
});

// A key whose maker's membership is suspended gives nothing until they are reactivated (part 2): shown as Paused.
test('a paused key is marked Paused and says why, with Revoke still offered', async () => {
  const { dom, org } = await mount();
  try {
    org.state.apiKeys[0].paused = true;
    await createApiKeysPage(dom.body, { api: createOrgApi(createRequest({ fetchImpl: org.fetch })), caps: { current: () => ({ org: { id: 'o1' }, limits: {} }), can: () => true, feature: () => true } }).enter();
    await settle(10);
    assert.match(dom.texts(), /Door sensor.*Paused.*the person who made it is suspended.*Revoke/s);
  } finally {
    dom.restore();
  }
});

test('a key line in plain words', () => {
  assert.match(keyLine({ prefix: 'abcd2345', scopes: ['live.view'], siteIds: null, active: true, expiresAt: null, lastUsedAt: null }),
    /^nvrk_abcd2345_… · 1 permission · Whole organisation · No end date · Never used$/);
  assert.match(keyLine({ prefix: 'x', scopes: [], siteIds: ['s'], active: false, revokedAt: '2026-11-01T00:00:00Z', lastUsedAt: '2026-10-01T00:00:00Z', lastUsedIp: '203.0.113.9' }),
    /1 site\(s\) · Revoked .* · Last used .* from 203\.0\.113\.9/);
  const tab = SETTINGS_PAGES.find((p) => p.sub === 'api-keys');
  assert.deepEqual([tab.perm, tab.cap], ['apiKeys.manage', 'api.keys']);
});

async function mount() {
  const dom = installAuthDom({ hash: '#/settings/api-keys' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const perms = ['recorders.read', 'live.view', 'playback.view', 'events.view', 'members.manage', 'apiKeys.manage', 'org.settings'];
  const org = createMockOrgServer({ auth, orgPerms: perms, features: { 'api.keys': true } });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createApiKeysPage(dom.body, { api: createOrgApi(request), caps });
  await page.enter();
  await settle(10);
  return { dom, org };
}

const button = (dom, text) => dom.findAll('button').find((b) => dom.texts(b).includes(text));
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const boxes = (dialog) => dialog.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox');

test('the list shows live keys with Revoke and ended ones marked', async () => {
  const { dom } = await mount();
  try {
    assert.match(dom.texts(), /Door sensor.*nvrk_abcd2345_….*Revoke.*Old script.*Revoked/s);
  } finally {
    dom.restore();
  }
});

test('New key: only allowed permissions, sites chosen, the key shown once', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'New key').click();
    await settle(10);
    const dialog = lastDialog(dom);
    const offered = boxes(dialog).map((b) => b.value);
    assert.ok(offered.includes('live.view') && offered.includes('events.view'));
    for (const barred of ['members.manage', 'apiKeys.manage', 'org.settings', 'ptz.control']) assert.equal(offered.includes(barred), false, barred);
    assert.match(dom.texts(dialog), /can't manage members, roles, sharing, settings or other keys/);
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.equal(org.log.some((l) => l.method === 'POST'), false, 'checked first');
    assert.match(dom.texts(dialog), /Give the key a name/);
    fill(dialog.querySelectorAll('input').find((i) => i.getAttribute('name') === 'name'), 'Shop door');
    boxes(dialog).find((b) => b.value === 'live.view').checked = true;
    boxes(dialog).find((b) => b.value === 's-gate').checked = true;
    dialog.querySelector('form').dispatch('submit');
    await settle(10);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { name: 'Shop door', scopes: ['live.view'], siteIds: ['s-gate'] });
    const shown = lastDialog(dom);
    assert.match(dom.texts(shown), /You won't see it again/);
    assert.match(shown.querySelector('input').value, /^nvrk_new\w*_S{43}$/);
    assert.ok(shown.querySelectorAll('button').some((b) => dom.texts(b).includes('Copy')));
    shown.querySelector('form').dispatch('submit');
    await settle(10);
    assert.match(dom.texts(), /Key created/);
    assert.doesNotMatch(dom.texts(), /S{43}/, 'the secret is not on the page once the dialog is closed');
  } finally {
    dom.restore();
  }
});

test('Revoke asks first, then the key is shown as revoked', async () => {
  const { dom, org } = await mount();
  try {
    button(dom, 'Revoke').click();
    await settle();
    const confirm = lastDialog(dom);
    assert.match(dom.texts(confirm), /stops working at once/);
    assert.ok(confirm.querySelectorAll('button').some((b) => b.textContent === 'Revoke key'));
    confirm.querySelector('form').dispatch('submit');
    await settle(10);
    assert.ok(org.log.some((l) => l.method === 'DELETE' && l.path === 'api/orgs/o1/api-keys/k1'));
    assert.match(dom.texts(), /Door sensor is revoked/);
  } finally {
    dom.restore();
  }
});
