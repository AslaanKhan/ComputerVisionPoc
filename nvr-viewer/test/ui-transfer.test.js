// Handing a recorder to another organisation from the Sites page (public/js/org/transfer-dialog.js, spec
// §16.5): the button only where the move is possible, the choices from GET /api/nvrs/:id/transfer-targets,
// a tick before anything moves, the move sent as the route takes it, and each refusal in plain words,
// against the org mock's transfer routes (mock-org-transfer.js, shaped as src/web/transfer-routes.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createCaps } from '../public/js/caps.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createSitesPage } from '../public/js/org/sites-page.js';
import { canHandOver, movedWords, noTargetsWords, transferErrorMessage } from '../public/js/org/transfer-dialog.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

const GATE = 'Front gate NVR';

async function mount({ activeOrg = 'o2', platformPerms, targets } = {}) {
  const dom = installAuthDom({ hash: '#/settings/sites' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com', stepUpFresh: true });
  const org = createMockOrgServer({ auth, ...(platformPerms ? { platformPerms } : {}) });
  org.state.activeOrg = activeOrg;
  if (targets) org.state.transferTargets = targets;
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createSitesPage(dom.body, { api: createOrgApi(request), caps });
  await page.enter();
  await settle(10);
  return { dom, org };
}

const button = (dom, label) => dom.findAll('button').find((b) => b.getAttribute('aria-label') === label || dom.texts(b).trim() === label);
const handOver = (dom) => button(dom, `Hand over ${GATE} to another organisation`);
const lastDialog = (dom) => dom.findAll('dialog').at(-1);
const named = (dialog, name) => dialog.querySelector(`[name="${name}"]`);
const submit = async (dialog) => { dialog.querySelector('form').dispatch('submit'); await settle(15); };

async function openDialog(dom) {
  handOver(dom).click();
  await settle(10);
  return lastDialog(dom);
}

test('hand-over words: who sees the button, why nothing is offered, refusals and what moved', () => {
  const caps = (features, perms) => ({ feature: (k) => Boolean(features[k]), can: (p) => perms.includes(p) });
  const rec = { id: 'a1b2c3d4', uuid: 'r-1' };
  assert.equal(canHandOver(caps({ 'integrator.transfer': true }, ['recorders.manage']), rec), true);
  assert.equal(canHandOver(caps({}, ['recorders.manage', 'platform.orgs.manage']), rec), true, 'platform staff');
  assert.equal(canHandOver(caps({}, ['recorders.manage']), rec), false, 'neither path');
  assert.equal(canHandOver(caps({ 'integrator.transfer': true }, []), rec), false, 'cannot manage it');
  assert.equal(canHandOver(caps({ 'integrator.transfer': true }, ['recorders.manage']), { id: 'a1b2c3d4' }), false, 'no sign-in (JSON mode)');
  assert.match(noTargetsWords({ items: [], inPlan: false }), /Your plan does not include/);
  assert.match(noTargetsWords({ items: [], inPlan: true }), /if you manage customers here, or if you manage recorders on one of its sites/);
  assert.equal(transferErrorMessage({ code: 'LIMIT_REACHED', details: { limit: 5, used: 5 } }, 'Beta Stores'),
    'Beta Stores already has 5 recorders, the most its plan allows. Nothing was moved.');
  assert.match(transferErrorMessage({ code: 'PERMISSION_DENIED' }, 'Beta Stores'), /manage recorders on that site of Beta Stores/);
  assert.match(transferErrorMessage({ code: 'STALE' }, 'X'), /changed while it was being moved/);
  assert.equal(movedWords('Gate', 'Beta Stores', 'Shop floor', { moved: { cameras: 4, clips: 1, bookmarks: 0, evidence: 0 } }),
    'Gate is now with Beta Stores, in Shop floor, with 4 cameras, 1 clip.');
});

test('an org without recorder transfer (and not staff) has no Hand over button', async () => {
  const { dom } = await mount({ activeOrg: 'o1' });
  try {
    assert.equal(handOver(dom), undefined);
    assert.ok(button(dom, `Move ${GATE} to another site`), 'the site move is still there');
  } finally {
    dom.restore();
  }
});

test('Hand over: the customer and its sites to choose from; nothing moves without the tick; then it moves', async () => {
  const { dom, org } = await mount();
  try {
    const dialog = await openDialog(dom);
    assert.ok(org.log.some((l) => l.method === 'GET' && l.path === 'api/nvrs/a1b2c3d4/transfer-targets'));
    assert.match(dom.texts(dialog), /Hand over Front gate NVR/);
    assert.match(dom.texts(dialog), /Our organisation keeps none of it/);
    assert.equal(named(dialog, 'toOrgId').value, 'o3');
    assert.deepEqual(named(dialog, 'toSiteId').querySelectorAll('option').map((o) => dom.texts(o)), ['Back office', 'Shop floor']);
    named(dialog, 'toOrgId').value = 'o4';
    named(dialog, 'toOrgId').dispatch('change');
    assert.deepEqual(named(dialog, 'toSiteId').querySelectorAll('option').map((o) => dom.texts(o)), ['Main room'], 'the sites follow the org');
    named(dialog, 'toOrgId').value = 'o3';
    named(dialog, 'toOrgId').dispatch('change');
    named(dialog, 'toSiteId').value = 's-bs-floor';

    await submit(dialog);
    assert.equal(dialog.open, true);
    assert.equal(org.log.some((l) => l.method === 'POST'), false, 'not without the tick');
    assert.equal(dialog.querySelector('.field-issue')?.textContent, 'Tick to confirm.');

    named(dialog, 'sure').checked = true;
    await submit(dialog);
    assert.deepEqual(org.log.find((l) => l.method === 'POST').body, { toOrgId: 'o3', toSiteId: 's-bs-floor' });
    assert.equal(org.log.find((l) => l.method === 'POST').path, 'api/nvrs/a1b2c3d4/transfer');
    assert.equal(dialog.open, false);
    assert.match(dom.texts(), /Front gate NVR is now with Beta Stores, in Shop floor, with 4 cameras, 2 clips, 1 bookmark/);
    assert.equal(handOver(dom), undefined, 'gone from this org\'s list');
  } finally {
    dom.restore();
  }
});

test('a refused move stays open with the reason in plain words', async () => {
  const { dom, org } = await mount();
  try {
    org.state.transferRefusal = { status: 409, body: { success: false, data: null, error: 'Limit reached.', code: 'LIMIT_REACHED', details: { limit: 2, used: 2 } } };
    const dialog = await openDialog(dom);
    named(dialog, 'sure').checked = true;
    await submit(dialog);
    assert.equal(dialog.open, true);
    assert.match(dom.texts(dialog), /Beta Stores already has 2 recorders, the most its plan allows\. Nothing was moved\./);
    assert.ok(handOver(dom), 'still here');
  } finally {
    dom.restore();
  }
});

test('nowhere to hand it to: the page says why and opens no dialog', async () => {
  const { dom } = await mount({ targets: [] });
  try {
    handOver(dom).click();
    await settle(10);
    assert.equal(dom.findAll('dialog').length, 0);
    assert.match(dom.texts(), /There is nowhere to hand it to/);
  } finally {
    dom.restore();
  }
});

test('platform staff outside an integrator org get the button and the list too', async () => {
  const { dom, org } = await mount({ activeOrg: 'o1', platformPerms: ['platform.orgs.manage'] });
  try {
    const dialog = await openDialog(dom);
    named(dialog, 'sure').checked = true;
    await submit(dialog);
    assert.deepEqual(org.state.transfers, [{ recorderId: 'a1b2c3d4', toOrgId: 'o3', toSiteId: 's-bs-back' }]);
  } finally {
    dom.restore();
  }
});
