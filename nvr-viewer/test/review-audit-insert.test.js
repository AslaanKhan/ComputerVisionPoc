// Who may write which audit row (review L2, spec §3.12, migration 0033). The tenant role writes only rows of
// its write org, and a platform-visible row only for a support session of that org: the staff member acting
// in their live session, or the org ending one. Rows of no org go through the audit module's own system
// capability; a write without a transaction uses the caller's scope, never the row's own org.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { openTenancyDb, makeOrg } from './helpers/tenancy-fixture.js';
import { seedSession, seedUser } from './helpers/db-seed.js';
import { createAudit } from '../src/audit/audit.js';
import { runInScope } from '../src/web/request-scope.js';

let t; let a; let b; let staff; let liveSession; let endedSession; let audit;

before(async () => {
  t = await openTenancyDb();
  a = await makeOrg(t, 'audit-ins-a');
  b = await makeOrg(t, 'audit-ins-b');
  staff = await seedUser(t.admin, 'staff@platform.test');
  const auth = await seedSession(t.admin, staff, 'staff-audit-ins');
  const session = async (ended) => (await t.admin.query(`insert into app.support_sessions (staff_user_id, org_id, mode, reason,
      auth_session_id, expires_at, ended_at, ended_reason)
    values ($1, $2, 'enter', 'customer asked for help', $3, now() + interval '1 hour', $4, $5) returning id`,
  [staff, a.org, auth, ended ? new Date().toISOString() : null, ended ? 'revoked_by_org' : null])).rows[0].id;
  liveSession = await session(false);
  endedSession = await session(true);
  audit = createAudit({ db: t.db, sys: { system: (reason, fn) => t.db.system(reason, fn) } });
});
after(() => t.close());

const INSERT = `insert into app.audit_events (org_id, platform_visible, actor_kind, actor_user_id, support_session_id,
  action, outcome) values ($1, $2, $3, $4, $5, $6, 'success')`;
const insertAs = (ctx, row) => t.db.tenant(ctx, (q) => q.query(INSERT, [row.org ?? null, row.visible ?? false,
  row.kind ?? 'user', row.actor ?? null, row.session ?? null, row.action ?? 'recorder.update']));
const rowsOf = async (action) => (await t.admin.query('select org_id, platform_visible, actor_kind from app.audit_events where action = $1',
  [action])).rows;
const scopeOf = (orgIds, userId = null) => ({ scope: { orgIds, writeOrgId: null, userId, requestId: 'test' }, entitlements: null });

test('the tenant role writes a plain row of its write org, and no other', async () => {
  // Arrange
  const writer = { userId: a.admin, orgIds: [a.org], writeOrgId: a.org };
  const reader = { userId: a.admin, orgIds: [a.org, b.org], writeOrgId: a.org };

  // Act
  await insertAs(writer, { org: a.org, actor: a.admin, action: 'review.plain' });
  const noOrg = await insertAs(writer, { org: null, actor: a.admin, action: 'review.no_org' }).catch((e) => e);
  const otherOrg = await insertAs(reader, { org: b.org, actor: a.admin, action: 'review.other_org' }).catch((e) => e);
  const readOnly = await insertAs({ userId: a.admin, orgIds: [a.org] }, { org: a.org, actor: a.admin, action: 'review.read_only' })
    .catch((e) => e);

  // Assert
  assert.equal((await rowsOf('review.plain')).length, 1);
  for (const err of [noOrg, otherOrg, readOnly]) assert.match(String(err?.message), /row-level security/);
});

test('a platform-visible row: only the staff member in their live support session of that org', async () => {
  // Arrange
  const asStaff = { userId: staff, orgIds: [a.org], writeOrgId: a.org };
  const staffRow = (session, action) => ({ org: a.org, visible: true, kind: 'staff', actor: staff, session, action });

  // Act
  await insertAs(asStaff, staffRow(liveSession, 'review.staff_live'));
  const ended = await insertAs(asStaff, staffRow(endedSession, 'review.staff_ended')).catch((e) => e);
  const noSession = await insertAs(asStaff, staffRow(null, 'review.staff_none')).catch((e) => e);
  const someoneElse = await insertAs({ ...asStaff, userId: a.admin },
    { ...staffRow(liveSession, 'review.staff_forged'), actor: staff }).catch((e) => e);
  const plainVisible = await insertAs({ userId: a.admin, orgIds: [a.org], writeOrgId: a.org },
    { org: a.org, visible: true, actor: a.admin, action: 'review.member_visible' }).catch((e) => e);

  // Assert
  assert.deepEqual(await rowsOf('review.staff_live'), [{ org_id: a.org, platform_visible: true, actor_kind: 'staff' }]);
  for (const err of [ended, noSession, someoneElse, plainVisible]) assert.match(String(err?.message), /row-level security/);
});

test('the org ending a support session writes its platform-visible row', async () => {
  // Act
  await insertAs({ userId: a.admin, orgIds: [a.org], writeOrgId: a.org },
    { org: a.org, visible: true, kind: 'user', actor: a.admin, session: endedSession, action: 'support.session.end' });
  const notEnded = await insertAs({ userId: a.admin, orgIds: [a.org], writeOrgId: a.org },
    { org: a.org, visible: true, kind: 'user', actor: a.admin, session: liveSession, action: 'support.session.end' }).catch((e) => e);

  // Assert
  assert.equal((await rowsOf('support.session.end')).length, 1);
  assert.match(String(notEnded?.message), /row-level security/);
});

test('write() without a transaction: a row of no org goes through the audit capability', async () => {
  // Act
  await audit.write({ action: 'auth.sign_in', outcome: 'allowed', userId: a.viewer });

  // Assert
  assert.deepEqual(await rowsOf('auth.sign_in'), [{ org_id: null, platform_visible: true, actor_kind: 'user' }]);
});

test('write() without a transaction: an org row only for an org of the caller\'s scope, read-only scopes included', async () => {
  // Act
  await runInScope(scopeOf([a.org], a.viewer), () => audit.write({ orgId: a.org, action: 'review.in_scope', userId: a.viewer }));
  const outside = await runInScope(scopeOf([a.org], a.viewer),
    () => audit.write({ orgId: b.org, action: 'review.out_of_scope', userId: a.viewer })).catch((e) => e);
  const noScope = await audit.write({ orgId: a.org, action: 'review.no_scope', userId: a.viewer }).catch((e) => e);

  // Assert
  assert.equal((await rowsOf('review.in_scope')).length, 1);
  assert.equal(outside?.code, 'AUDIT_SCOPE');
  assert.equal(noScope?.code, 'AUDIT_SCOPE');
  assert.deepEqual([...await rowsOf('review.out_of_scope'), ...await rowsOf('review.no_scope')], []);
});

test('write() without a transaction: the staff member\'s row in their scope is platform-visible', async () => {
  // Act
  await runInScope(scopeOf([a.org], staff), () => audit.write({ orgId: a.org, action: 'review.staff_request',
    principal: { kind: 'user', userId: staff, support: { id: liveSession, orgId: a.org, mode: 'enter' } } }));

  // Assert
  assert.deepEqual(await rowsOf('review.staff_request'), [{ org_id: a.org, platform_visible: true, actor_kind: 'staff' }]);
});
