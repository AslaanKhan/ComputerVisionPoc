// T5.4: support sessions in both logs, the email to the org's Owners at start, and the org ending a session.
// Uses the real audit module (src/audit), so the rows are the ones the org and the platform will read.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { openTestDb } from './helpers/test-db.js';
import { buildTenancy, DAY, IPS } from './fixtures/tenancy.js';
import { createAudit } from '../src/audit/audit.js';
import { toAuditRow } from '../src/audit/entry.js';
import { createAuditLog, readPlatformAudit } from '../src/audit/query.js';
import { createSupportSessions, readSupport } from '../src/platform/support-sessions.js';
import { createIntegratorService } from '../src/platform/integrators.js';
import { createOrgSupport } from '../src/platform/org-support.js';
import { createPlatformAudit } from '../src/platform/platform-audit.js';
import { readSnapshot } from '../src/policy/snapshot.js';

const HOUR = 3600e3;
const NOW = DAY + 2 * HOUR;
let t;
let world;
let staffSessions;
let integrators;
let orgSupport;
let auditLog;
const mail = [];
const auth = {};

before(async () => {
  t = await openTestDb();
  world = await buildTenancy(t);
  const audit = createAudit({ db: t.db });
  const notify = { enqueue: async (_q, n) => { mail.push(n); } };
  staffSessions = createSupportSessions({ sys: t.systemFor('src/platform/support-sessions.js'), audit, notify });
  integrators = createIntegratorService({ orgKeys: { createForOrg: async () => {} }, sys: t.systemFor('src/platform/integrators.js'), audit, notify,
    publicUrl: 'https://nvr.example.test' });
  orgSupport = createOrgSupport({ db: t.db, audit });
  auditLog = createAuditLog({ db: t.db, audit });
  for (const name of ['support', 'sec-owner', 'acme-owner', 'acme-viewer', 'beta-owner']) {
    auth[name] = (await t.admin.query(`insert into app.sessions (token_hash, kind, user_id, auth_at, security_version,
      idle_expires_at, absolute_expires_at) values ($1, 'user', $2, $3, 1, $4, $4) returning id`,
    [randomBytes(32), world.ids.users[name], new Date(NOW - 60e3), new Date(NOW + 12 * HOUR)])).rows[0].id;
  }
});
after(async () => { await t?.close(); });

const id = (k) => world.ids.orgs[k];
const code = async (promise) => promise.then(() => 'OK', (err) => err.code ?? err.message);
const snap = (orgKey, user) => t.systemFor('src/policy/snapshot.js').system('policy-load', (q) => readSnapshot(q,
  { orgId: id(orgKey), userId: world.ids.users[user], now: NOW })).then((r) => r.snapshot);
async function member(user, orgKey) {
  return { principal: { kind: 'user', userId: world.ids.users[user], sessionId: auth[user], authAt: NOW - 60e3,
    amr: ['pwd', 'otp'] }, snapshot: await snap(orgKey, user), ctx: { now: NOW, ip: IPS.office } };
}
const staff = async () => ({ principal: { ...(await world.principal('support', { at: NOW })), sessionId: auth.support },
  ctx: { now: NOW, ip: '203.0.113.7' } });
const enter = { orgId: '', mode: 'enter', reason: 'customer ticket 1234: cameras offline' };
const platformLog = (filters = {}) => t.db.system('platform-console', (q) => readPlatformAudit(q, { orgIds: null }, filters));
const orgLog = async (filters = {}) => auditLog.list(await member('acme-owner', 'acme'), filters);
const setSecurity = (orgKey, security) => t.admin.query('update app.orgs set security = $2 where id = $1',
  [id(orgKey), JSON.stringify(security)]);

test('a staff session: the Owners get support_access, the start is in the org log and the platform log', async () => {
  mail.length = 0;
  const { session } = await staffSessions.start(await staff(), { ...enter, orgId: id('acme') });
  assert.deepEqual(mail.map((m) => [m.to, m.template]), [['acme-owner@x.test', 'support_access']], 'Owners only');
  assert.deepEqual([mail[0].params.orgName, mail[0].params.staffName, mail[0].params.reason],
    ['Acme', 'support', 'customer ticket 1234: cameras offline']);
  assert.match(mail[0].params.when, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/);

  const inOrg = (await orgLog({ action: 'support.session.start' })).items;
  const inPlatform = (await platformLog({ action: 'support.session.start' })).items;
  assert.ok(inOrg.some((i) => i.resource?.id === session.id), 'the customer sees it');
  assert.ok(inPlatform.some((i) => i.resource?.id === session.id && i.orgId === id('acme')), 'the platform sees it');
  assert.equal(inOrg.find((i) => i.resource?.id === session.id).actor.kind, 'staff');
  await staffSessions.end(await staff(), session.id, {});
});

test('an org that turned support emails off gets none; the audit rows are still written', async () => {
  mail.length = 0;
  await setSecurity('acme', { supportEmails: false });
  try {
    const { session } = await staffSessions.start(await staff(), { ...enter, orgId: id('acme') });
    assert.deepEqual(mail, []);
    assert.ok((await orgLog({ action: 'support.session.start' })).items.some((i) => i.resource?.id === session.id));
    await staffSessions.end(await staff(), session.id, {});
  } finally {
    await setSecurity('acme', {});
  }
});

test('the org sees its sessions and ends a live one: the staff member is out, both logs record it', async () => {
  const { session } = await staffSessions.start(await staff(), { ...enter, orgId: id('acme') });
  const owner = await member('acme-owner', 'acme');
  const live = await orgSupport.list(owner, { live: true });
  assert.deepEqual(live.items.map((s) => s.id), [session.id]);
  assert.ok((await orgSupport.list(owner)).items.length > 1, 'history too');

  assert.equal(await code(orgSupport.end(await member('acme-viewer', 'acme'), session.id)), 'PERMISSION_DENIED', 'a viewer cannot');
  assert.equal(await code(orgSupport.list(await member('acme-viewer', 'acme'))), 'PERMISSION_DENIED');
  assert.equal(await code(orgSupport.end(await member('beta-owner', 'beta'), session.id)), 'NOT_FOUND', 'another org');
  assert.equal(await code(orgSupport.end(owner, 'not-a-uuid')), 'NOT_FOUND');

  const ended = await orgSupport.end(owner, session.id, { reason: 'we did not ask for this' });
  assert.deepEqual([ended.endedReason, ended.endedAt], ['revoked_by_org', new Date(NOW).toISOString()]);
  assert.equal(await code(orgSupport.end(owner, session.id)), 'NOT_FOUND', 'already ended');
  const support = await t.systemFor('src/platform/support-sessions.js').system('platform-console', (q) => readSupport(q, session.id, NOW));
  assert.equal(support, null, 'the staff member\'s next request is back in their own org');

  const endOrg = (await orgLog({ action: 'support.session.end' })).items.filter((i) => i.resource?.id === session.id);
  const endPlat = (await platformLog({ action: 'support.session.end' })).items.filter((i) => i.resource?.id === session.id);
  assert.equal(endOrg.length, 1);
  assert.deepEqual([endOrg[0].actor.kind, endOrg[0].details.endedReason], ['user', 'revoked_by_org']);
  assert.equal(endPlat.length, 1, 'staff see that the customer ended it');
});

test('an integrator entering a customer org: the Owners are told who, the rows stay in the customer\'s log', async () => {
  mail.length = 0;
  const sec = await member('sec-owner', 'secureco');
  const { session } = await integrators.enterChild(sec, { orgId: id('acme'), reason: 'customer says camera 3 is down' });
  assert.deepEqual(mail.map((m) => [m.to, m.template, m.params.staffName]),
    [['acme-owner@x.test', 'support_access', 'sec-owner (SecureCo)']]);

  assert.ok((await orgLog({ action: 'support.session.start' })).items.some((i) => i.resource?.id === session.id));
  assert.equal((await platformLog({ action: 'support.session.start' })).items.filter((i) => i.resource?.id === session.id).length, 0,
    'not platform support: the platform log does not carry it');

  const owner = await member('acme-owner', 'acme');
  assert.equal((await orgSupport.list(owner, { live: true })).items[0].via, 'integrator');
  await orgSupport.end(owner, session.id);
  assert.equal((await platformLog({ action: 'support.session.end' })).items.filter((i) => i.resource?.id === session.id).length, 0);
});

test('audit: what an integrator\'s people do in a customer org is theirs, not platform support', () => {
  const support = { id: '0190a000-0000-7000-8000-000000000001', mode: 'enter', via: 'integrator', parentOrgId: id('secureco') };
  const row = toAuditRow({ orgId: id('acme'), action: 'recorder.update', outcome: 'success',
    principal: { kind: 'user', userId: world.ids.users['sec-owner'], support } });
  assert.deepEqual([row.actor_kind, row.platform_visible, row.support_session_id, row.details.via, row.details.parentOrgId],
    ['user', false, support.id, 'integrator', id('secureco')]);
  const staffRow = toAuditRow({ orgId: id('acme'), action: 'recorder.update', outcome: 'success',
    principal: { kind: 'user', userId: world.ids.users.support, support: { ...support, via: 'platform' } } });
  assert.deepEqual([staffRow.actor_kind, staffRow.platform_visible], ['staff', true]);
});

test('the platform log for the console: within the staff member\'s org scope, platform.audit.read only', async () => {
  const log = createPlatformAudit({ sys: t.systemFor('src/platform/platform-audit.js') });
  const mine = await log.list(await staff(), { action: 'support.session.' });
  assert.ok(mine.items.length > 0);
  assert.deepEqual([...new Set(mine.items.map((i) => i.orgId))], [id('acme')], 'support\'s scope is Acme');
  const sec = await member('sec-owner', 'secureco');
  assert.equal(await code(log.list(sec, {})), 'PERMISSION_DENIED', 'not platform staff');
});
