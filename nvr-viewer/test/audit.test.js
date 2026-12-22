// The audit log (T3.11, spec §3.12, §9.1, §11.2-§11.3, §12.9): one write(entry, q) for every lane, with
// redaction; support sessions land in both the org's and the platform's log; the org log is paged with an
// opaque cursor and filtered; CSV export is capped at 31 days behind audit.export.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg, actorFor, roleId, NOW } from './helpers/tenancy-fixture.js';
import { createAudit, shouldAudit } from '../src/audit/audit.js';
import { createAuditLog, readPlatformAudit } from '../src/audit/query.js';
import { redactDetails } from '../src/audit/redact.js';
import { createMembersService } from '../src/tenancy/members.js';
import { runInScope } from '../src/web/request-scope.js';
import { actionOf } from '../src/audit/entry.js';
import { PERMISSION_KEYS } from '../src/policy/permissions.js';

let t; let w; let ent; let audit; let log;

before(async () => {
  t = await openTenancyDb();
  w = await makeOrg(t, 'audit-biz');
  ent = await makeOrg(t, 'audit-ent', { plan: 'enterprise' });
  // Rows of no org go through the audit module's capability (review L2); the test db lends it.
  audit = createAudit({ db: t.db, sys: { system: (reason, fn) => t.db.system(reason, fn) } });
  log = createAuditLog({ db: t.db, audit });
});
after(() => t.close());

const rowsOf = async (where, params) => (await t.admin.query(`select *, host(ip) as ip_text from app.audit_events
  where ${where} order by at, id`, params)).rows;

async function refused(fn) {
  try { await fn(); } catch (err) { return err; }
  assert.fail('expected a refusal');
}

// ---- writing ----

test('the tenancy services write through it, in their own transaction, with the actor\'s name', async () => {
  const members = createMembersService({ db: t.db, audit });
  const actor = await actorFor(t, w.org, w.admin);
  const withIp = { ...actor, ctx: { ...actor.ctx, ip: '203.0.113.9' } };
  await members.patch(withIp, w.viewer, { roleId: await roleId(t.admin, 'operator') });
  const [row] = await rowsOf("org_id = $1 and action = 'member.update'", [w.org]);
  assert.equal(row.actor_kind, 'user');
  assert.equal(row.actor_user_id, w.admin);
  assert.equal(row.actor_label, 'admin');
  assert.equal(row.outcome, 'success');
  assert.equal(row.platform_visible, false);
  assert.equal(row.resource_type, 'user');
  assert.equal(row.ip_text, '203.0.113.9');
  assert.equal(row.request_id, 'test-request');
});

test('staff entering an org: kind staff, the support session, and visible in both logs', async () => {
  const session = '0190a0a0-0000-7000-8000-000000000001';
  const staff = w.owner; // any user id works for the label
  // The row's shape; who may write it (a live support session) is in review-audit-insert.test.js.
  await t.db.system('platform-console', (q) => audit.write({ orgId: w.org, action: 'recorder.update',
    principal: { kind: 'user', userId: staff, support: { id: session, orgId: w.org, mode: 'enter' } } }, q));
  const [row] = await rowsOf("action = 'recorder.update' and org_id = $1", [w.org]);
  assert.equal(row.actor_kind, 'staff');
  assert.equal(row.support_session_id, session);
  assert.equal(row.platform_visible, true);
  assert.match(row.actor_label, /\(platform support\)$/);
});

test('impersonation: the staff member is the actor, the target only in details', async () => {
  await t.db.system('platform-console', (q) => audit.write({ orgId: w.org, action: 'bookmark.create', principal: { kind: 'user',
    userId: w.owner, support: { id: '0190a0a0-0000-7000-8000-000000000002', orgId: w.org, mode: 'impersonate',
      targetUserId: w.viewer } } }, q));
  const [row] = await rowsOf("action = 'bookmark.create'", []);
  assert.equal(row.actor_kind, 'impersonation');
  assert.equal(row.actor_user_id, w.owner);
  assert.equal(row.details.targetUserId, w.viewer);
  assert.equal(row.platform_visible, true);
});

test('identity-shaped events (no org, no transaction): user actor, outcome mapped, extras in details', async () => {
  await audit.write({ action: 'auth.sign_in', outcome: 'allowed', userId: w.viewer, ip: '198.51.100.7', amr: ['pwd'] });
  await audit.write({ action: 'auth.sign_in', outcome: 'totp_required', userId: w.viewer, ip: 'not-an-ip' });
  await audit.write({ action: 'auth.sign_in', outcome: 'denied', userId: null, ip: '198.51.100.8' });
  const rows = await rowsOf("action = 'auth.sign_in'", []);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((r) => r.outcome), ['success', 'success', 'denied']);
  assert.deepEqual(rows[0].details, { amr: ['pwd'] });
  assert.equal(rows[1].details.status, 'totp_required');
  assert.equal(rows[1].ip, null);
  assert.equal(rows[2].actor_kind, 'system');
  assert.ok(rows.every((r) => r.org_id === null && r.platform_visible === true));
});

test('API keys and guest links are their own kinds', async () => {
  // Without a transaction, in the request's scope (the guest's org).
  await runInScope({ scope: { orgIds: [w.org], writeOrgId: null, userId: null, requestId: 'test' }, entitlements: null },
    () => audit.write({ orgId: w.org, action: 'clip.download', principal: { kind: 'guest', shareLink: { id: 'link-1' } } }));
  const [guest] = await rowsOf("action = 'clip.download'", []);
  assert.equal(guest.actor_kind, 'guest');
  assert.equal(guest.actor_label, 'Guest link');
  assert.equal(guest.details.shareLinkId, 'link-1');
});

test('a permission named in camelCase is written in lower case (route rows use the permission as the action)', async () => {
  // Found on the VM (2026-12-22): opening the API keys page logged "audit write failed for apiKeys.manage".
  const named = { apiKeys: 'api_keys.manage', shareLinks: 'share_links.manage',
    approveCertificate: 'recorders.approve_certificate', crossOrg: 'grants.cross_org' };
  const perms = ['apiKeys.manage', 'shareLinks.manage', 'recorders.approveCertificate', 'grants.crossOrg'];
  await runInScope({ scope: { orgIds: [w.org], writeOrgId: null, userId: null, requestId: 'test' }, entitlements: null },
    () => Promise.all(perms.map((action) => audit.write({ orgId: w.org, action, actorKind: 'system' }))));
  const written = (await rowsOf('action = any($1::text[])', [Object.values(named)])).map((r) => r.action).sort();
  assert.deepEqual(written, Object.values(named).sort());
  for (const key of PERMISSION_KEYS) assert.match(actionOf(key), /^[a-z][a-z_]*(\.[a-z_]+)+$/, key);
});

test('a malformed action is a programming error; the database never sees it', async () => {
  await assert.rejects(audit.write({ action: 'Member Update' }), TypeError);
  await assert.rejects(audit.write({ action: 'member.update', outcome: 'Not valid!' }), TypeError);
});

test('redaction: secrets, tokens, links and credential-looking values never reach the log', () => {
  const out = redactDetails({
    password: 'p', newPassword: 'p', tokenHash: 'h', totpSecret: 's', resetLink: 'https://x/r?t=1',
    nested: { apiKey: 'nvrk_ab_cd', list: [{ secret: 1 }, 'Bearer abc', '$argon2id$v=19$m=1'] },
    apiKeyId: 'k1', passkeyId: 'p1', featureKey: 'live.view', name: 'x'.repeat(2000), count: 3,
  });
  assert.equal(out.password, '[redacted]');
  assert.equal(out.newPassword, '[redacted]');
  assert.equal(out.tokenHash, '[redacted]');
  assert.equal(out.totpSecret, '[redacted]');
  assert.equal(out.resetLink, '[redacted]');
  assert.equal(out.nested.apiKey, '[redacted]');
  assert.deepEqual(out.nested.list, [{ secret: '[redacted]' }, '[redacted]', '[redacted]']);
  assert.equal(out.apiKeyId, 'k1');
  assert.equal(out.passkeyId, 'p1');
  assert.equal(out.featureKey, 'live.view');
  assert.ok(out.name.length <= 501);
  assert.equal(out.count, 3);
});

test('shouldAudit: writes always, reads only for downloads, evidence, impersonation and guests', () => {
  const user = { kind: 'user', userId: 'u' };
  assert.equal(shouldAudit({ perm: 'settings.write', principal: user }), true);
  assert.equal(shouldAudit({ perm: 'live.view', principal: user }), false);
  assert.equal(shouldAudit({ perm: 'exports.download', principal: user }), true);
  assert.equal(shouldAudit({ perm: 'evidence.read', principal: user }), true);
  assert.equal(shouldAudit({ perm: 'live.view', principal: { ...user, support: { mode: 'impersonate' } } }), true);
  assert.equal(shouldAudit({ perm: 'live.view', principal: { kind: 'guest' } }), true);
});

test('shouldAudit: every read in a support session is audited, entered or impersonated, staff or integrator', () => {
  const user = { kind: 'user', userId: 'u' };
  for (const support of [{ mode: 'enter' }, { mode: 'enter', via: 'integrator' }, { mode: 'impersonate' }]) {
    assert.equal(shouldAudit({ perm: 'live.view', principal: { ...user, support } }), true, JSON.stringify(support));
    assert.equal(shouldAudit({ perm: 'playback.view', principal: { ...user, support } }), true);
  }
});

// ---- reading ----

async function seedEvents(org, count, action = 'site.update') {
  for (let i = 0; i < count; i += 1) {
    await t.admin.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, actor_user_id,
      actor_label, action, outcome, resource_type, resource_id, at)
      values ($1, false, 'user', $2, $3, $4, 'success', 'site', $5, $6)`,
    [org, ent.owner, i % 2 ? 'Asha' : 'Ravi', action, `site-${i}`, new Date(NOW - (count - i) * 60e3)]);
  }
}

test('the org log: newest first, paged with an opaque cursor, nothing repeated or lost', async () => {
  await seedEvents(ent.org, 5);
  const actor = await actorFor(t, ent.org, ent.admin);
  const seen = [];
  let cursor;
  do {
    const page = await log.list(actor, { action: 'site.', limit: '2', ...(cursor ? { cursor } : {}) });
    seen.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  assert.equal(seen.length, 5);
  assert.deepEqual(seen.map((i) => i.resource.id), ['site-4', 'site-3', 'site-2', 'site-1', 'site-0']);
  const item = seen[0];
  assert.deepEqual(Object.keys(item).sort(), ['action', 'actor', 'at', 'details', 'id', 'ip', 'outcome', 'resource']);
  assert.deepEqual(item.actor, { kind: 'user', label: 'Ravi' });
  assert.equal(item.details, null);
  assert.equal((await refused(() => log.list(actor, { cursor: 'nonsense' }))).code, 'VALIDATION');
});

test('the org log filters: actor text, action prefix, resource, time range with `to` exclusive', async () => {
  const actor = await actorFor(t, ent.org, ent.admin);
  const byActor = await log.list(actor, { actor: 'ash', action: 'site.' });
  assert.equal(byActor.items.length, 2);
  const byResource = await log.list(actor, { resource: 'site-3' });
  assert.deepEqual(byResource.items.map((i) => i.resource.id), ['site-3']);
  const from = new Date(NOW - 4 * 60e3).toISOString();
  const to = new Date(NOW - 2 * 60e3).toISOString();
  const ranged = await log.list(actor, { from, to, action: 'site.' });
  assert.deepEqual(ranged.items.map((i) => i.resource.id), ['site-2', 'site-1']);
  const escaped = await log.list(actor, { action: 'site_%' });
  assert.equal(escaped.items.length, 0);
  assert.equal((await refused(() => log.list(actor, { from: 'yesterday' }))).code, 'VALIDATION');
});

test('the org log needs audit.read, and shows only its own org', async () => {
  const denied = await refused(async () => log.list(await actorFor(t, ent.org, ent.operator), {}));
  assert.equal(denied.code, 'PERMISSION_DENIED');
  const other = await log.list(await actorFor(t, w.org, w.owner), { action: 'site.' });
  assert.equal(other.items.length, 0);
  const own = await log.list(await actorFor(t, w.org, w.owner), { action: 'recorder.' });
  assert.equal(own.items[0].actor.kind, 'staff');
});

test('the platform log: platform-visible rows of every org, or of the staff member\'s orgs', async () => {
  const all = await t.db.system('platform-console', (q) => readPlatformAudit(q, { orgIds: null }, {}));
  assert.ok(all.items.some((i) => i.action === 'recorder.update' && i.orgId === w.org));
  assert.ok(all.items.some((i) => i.action === 'auth.sign_in' && i.orgId === null));
  assert.equal(all.items.some((i) => i.action === 'member.update'), false); // the org's own, not platform-visible
  const scoped = await t.db.system('platform-console', (q) => readPlatformAudit(q, { orgIds: [ent.org] }, {}));
  assert.equal(scoped.items.some((i) => i.orgId === w.org), false);
});

test('the platform log: an integrator\'s customers only for a scope entry that includes them', async () => {
  const { seedOrg } = await import('./helpers/db-seed.js');
  const integrator = await seedOrg(t.admin, { slug: 'audit-int', kind: 'integrator', plan: 'business' });
  const customer = await seedOrg(t.admin, { slug: 'audit-cust', parent: integrator });
  for (const org of [integrator, customer]) {
    await t.admin.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, actor_label, action, outcome)
      values ($1, true, 'staff', 'Sam (platform support)', 'support.start', 'success')`, [org]);
  }
  const read = (scope) => t.db.system('platform-console', (q) => readPlatformAudit(q, scope, { action: 'support.' }));
  const orgsOf = (page) => new Set(page.items.map((i) => i.orgId));

  const alone = orgsOf(await read({ orgIds: [integrator] }));
  assert.ok(alone.has(integrator));
  assert.equal(alone.has(customer), false, 'no include_children: the customers stay hidden');
  const withKids = orgsOf(await read({ orgIds: [integrator], withChildren: [integrator] }));
  assert.ok(withKids.has(customer));
  // Children only of a listed org: naming an org in withChildren alone opens nothing.
  const sneaky = orgsOf(await read({ orgIds: [w.org], withChildren: [integrator] }));
  assert.equal(sneaky.has(customer) || sneaky.has(integrator), false);
  const all = orgsOf(await read({ orgIds: null }));
  assert.ok(all.has(customer) && all.has(integrator));
});

test('items name their resource where it can still be resolved, and null once it is gone', async () => {
  const org = await makeOrg(t, 'audit-names');
  const viewerRole = await roleId(t.admin, 'viewer');
  const gone = '0190f0c0-0000-7000-8000-0000000000ff';
  const rows = [['site', org.site], ['recorder', org.recorder], ['camera', org.cameras[0]], ['role', viewerRole],
    ['user', org.viewer], ['site', gone], ['grant', gone]];
  for (const [type, id] of rows) {
    await t.admin.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, actor_label, action, outcome,
      resource_type, resource_id) values ($1, false, 'user', 'Ann', 'thing.update', 'success', $2, $3)`, [org.org, type, id]);
  }
  const { items } = await log.list(await actorFor(t, org.org, org.owner), { action: 'thing.' });
  const nameOf = (type, id) => items.find((i) => i.resource.type === type && i.resource.id === id).resource.name;
  assert.equal(nameOf('site', org.site), 'Main');
  assert.equal(typeof nameOf('recorder', org.recorder), 'string');
  assert.equal(typeof nameOf('camera', org.cameras[0]), 'string');
  assert.equal(nameOf('role', viewerRole), 'Viewer');
  assert.equal(nameOf('user', org.viewer), 'viewer');
  assert.equal(nameOf('site', gone), null);
  assert.equal(nameOf('grant', gone), null);
});

test('CSV export: 31 calendar days still fit across a daylight-saving change (31 x 24 h + 1 h)', async () => {
  const actor = await actorFor(t, ent.org, ent.admin);
  const autumn = await log.exportCsv(actor, { from: '2026-10-01T00:00:00+02:00', to: '2026-11-01T00:00:00+01:00' });
  assert.match(autumn.filename, /\.csv$/);
  const over = await refused(() => log.exportCsv(actor, { from: '2026-10-01T00:00:00+02:00', to: '2026-11-01T01:00:00+01:00' }));
  assert.equal(over.code, 'VALIDATION');
});

test('CSV export: audit.export, at most 31 days, one header line, cells safe for spreadsheets', async () => {
  const biz = await actorFor(t, w.org, w.owner);
  const range = { from: new Date(NOW - 86400e3).toISOString(), to: new Date(NOW + 86400e3).toISOString() };
  const gated = await refused(() => log.exportCsv(biz, range));
  assert.equal(gated.code, 'NOT_IN_PLAN');
  const actor = await actorFor(t, ent.org, ent.admin);
  const long = await refused(() => log.exportCsv(actor, { from: '2026-01-01T00:00:00Z', to: '2026-02-02T00:00:00Z' }));
  assert.equal(long.code, 'VALIDATION');
  await t.admin.query(`insert into app.audit_events (org_id, platform_visible, actor_kind, actor_label, action, outcome,
    at) values ($1, false, 'user', '=HYPERLINK("x")', 'site.create', 'success', $2)`, [ent.org, new Date(NOW)]);
  const { filename, lines } = await log.exportCsv(actor, range);
  assert.match(filename, /^audit-audit-ent-\d{8}-\d{8}\.csv$/);
  const text = [];
  for await (const line of lines) text.push(line);
  assert.match(text[0], /^at,actor_kind,actor_label,action,outcome/);
  assert.ok(text.length >= 1 + 6); // the header, the five seeded rows and the formula row (and maybe the export's own)
  assert.ok(text.some((l) => l.includes('"\'=HYPERLINK(""x"")"')));
  const [exported] = await rowsOf("org_id = $1 and action = 'audit.export'", [ent.org]);
  assert.equal(exported.actor_user_id, ent.admin);
});
