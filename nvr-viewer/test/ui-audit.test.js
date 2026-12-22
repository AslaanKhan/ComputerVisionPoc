import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequest } from '../public/js/api.js';
import { createOrgApi } from '../public/js/org/org-api.js';
import { createAuditPage } from '../public/js/org/audit-page.js';
import {
  actorText, auditQuery, detailRows, exportRange, isSupportActor, resourceText,
} from '../public/js/org/audit-model.js';
import { createCaps } from '../public/js/caps.js';
import { createMockAuthServer } from './helpers/mock-auth-server.js';
import { createMockOrgServer } from './helpers/mock-org-server.js';
import { installAuthDom, settle } from './helpers/auth-dom.js';

test('filters become query parameters; the To day is included', () => {
  const q = auditQuery({ from: '2026-12-01', to: '2026-12-02', actor: ' Ana ', action: '', resource: 'recorder' });
  assert.equal(q.from, new Date('2026-12-01T00:00:00').toISOString());
  assert.equal(q.to, new Date('2026-12-03T00:00:00').toISOString());
  assert.equal(q.actor, 'Ana');
  assert.equal('action' in q, false);
  assert.deepEqual(auditQuery({}), {});
});

test('a CSV download needs both days, in order, at most 31 days', () => {
  assert.match(exportRange({ from: '2026-12-01' }).error, /Pick a From and a To/);
  assert.match(exportRange({ from: '2026-12-05', to: '2026-12-01' }).error, /before/);
  assert.match(exportRange({ from: '2026-11-01', to: '2026-12-02' }).error, /at most 31 days/);
  assert.ok(exportRange({ from: '2026-11-01', to: '2026-12-01' }).from);
});

test('rows in plain words; staff are platform support', () => {
  assert.equal(isSupportActor({ kind: 'staff' }), true);
  assert.equal(isSupportActor({ kind: 'impersonation' }), true);
  assert.equal(isSupportActor({ kind: 'user' }), false);
  assert.equal(actorText({ kind: 'system' }), 'The system');
  assert.equal(resourceText({ type: 'recorder', id: 'a1', name: 'Gate' }), 'Gate');
  assert.equal(resourceText({ type: 'recorder', id: 'a1' }), 'recorder a1');
  assert.deepEqual(detailRows({ outcome: 'failure', ip: '203.0.113.5', details: { reason: 'x', n: 2 } }),
    [['Result', 'Refused or failed'], ['From address', '203.0.113.5'], ['On', '—'], ['reason', 'x'], ['n', '2']]);
});

async function mountAudit() {
  const dom = installAuthDom({ hash: '#/settings/audit' });
  const auth = createMockAuthServer({ signedIn: 'ana@example.com' });
  const org = createMockOrgServer({ auth });
  const request = createRequest({ fetchImpl: org.fetch });
  const caps = createCaps({ load: () => request('GET', 'api/me/capabilities'), watch: () => () => undefined });
  await caps.start();
  const page = createAuditPage(dom.body, { api: createOrgApi(request), caps });
  await page.enter();
  await settle();
  return { dom, org };
}

test('audit: first page, then the next by cursor', async () => {
  const { dom } = await mountAudit();
  try {
    assert.equal(dom.findAll('.org-audit-toggle').length, 25);
    assert.match(dom.texts(), /Showing 25 entries; there are more\./);
    assert.match(dom.texts(), /Platform support/);
    dom.findAll('button').find((b) => b.textContent === 'Show more').click();
    await settle();
    assert.equal(dom.findAll('.org-audit-toggle').length, 50);
    dom.findAll('button').find((b) => b.textContent === 'Show more').click();
    await settle();
    assert.equal(dom.findAll('.org-audit-toggle').length, 57);
    assert.equal(dom.findAll('button').find((b) => b.textContent === 'Show more').hidden, true);
  } finally {
    dom.restore();
  }
});

test('audit: a row opens to its details', async () => {
  const { dom } = await mountAudit();
  try {
    const toggle = dom.findAll('.org-audit-toggle')[0];
    const details = dom.findAll('.org-audit-details')[0];
    assert.equal(details.hidden, true);
    toggle.click();
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.equal(details.hidden, false);
    assert.match(dom.texts(details), /203\.0\.113\.5/);
  } finally {
    dom.restore();
  }
});

test('audit: filters go to the server and start again from the first page', async () => {
  const { dom } = await mountAudit();
  try {
    dom.findAll('input').find((i) => i.getAttribute('name') === 'action').value = 'role.';
    dom.find('form').dispatch('submit');
    await settle();
    const rows = dom.findAll('.org-audit-action');
    assert.ok(rows.length > 0 && rows.every((r) => r.textContent.startsWith('role.')));
  } finally {
    dom.restore();
  }
});
