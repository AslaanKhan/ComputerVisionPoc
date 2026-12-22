// The platform console's routes for the org mock (spec §12.4; UI contract §12.9), for UI tests only. The
// catalogue, plans, entitlements and the dependent-switch planner are the server's own modules
// (src/features), so the mock refuses and cascades exactly as the server does.
import { FEATURES, FEATURE_KEYS } from '../../src/features/catalogue.js';
import { PLANS, PLAN_KEYS } from '../../src/features/plans.js';
import { computeEntitlements } from '../../src/features/entitlements.js';
import { ceilingFor, planToggle } from '../../src/features/dependencies.js';
import { fail, invalid, noContent, ok } from './mock-envelope.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');
/** How long an org has to answer a request (approvals.js PENDING_MS). */
const APPROVAL_PENDING_MS = 24 * 3600e3;

const org = (id, name, kind, planKey, extra = {}) => ({
  id, slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-'), name, kind, planKey, status: 'active', parentOrgId: null,
  security: {}, createdAt: '2026-11-01T00:00:00.000Z', deletionDueAt: null, ...extra,
});

/** Plans as mutable value maps (the console changes them), orgs, overrides and kill switches. */
export function platformState() {
  return {
    plans: Object.fromEntries(PLAN_KEYS.map((k) => [k, { ...PLANS[k], values: new Map(PLANS[k].features) }])),
    platformOrgs: [
      org('o1', 'Acme', 'business', 'business'),
      org('o2', 'SecureCo', 'integrator', 'integrator'),
      org('o3', 'Beta Stores', 'business', 'pro', { parentOrgId: 'o2' }),
      org('o4', 'Gamma Retail', 'business', 'business', { parentOrgId: 'o2', status: 'suspended', security: { supportApprovalRequired: true } }),
      org('o9', 'NVR Platform', 'platform', 'internal'),
    ],
    overrides: { o3: [{ featureKey: 'recordings.export', enabled: true, reason: 'Trial for December', expiresAt: '2027-01-31T00:00:00.000Z' }] },
    killSwitches: [],
    staff: [
      { userId: 'u-ana@example.com', email: 'ana@example.com', displayName: 'Ana Khan', roleKey: 'super_admin', roleName: 'Super Admin', orgScope: 'all', orgs: [], grantedAt: '2026-11-01T00:00:00.000Z', note: null, hasPasskey: false, hasTotp: true },
      { userId: 'u-sam', email: 'sam@platform.test', displayName: 'Sam Lee', roleKey: 'support', roleName: 'Support', orgScope: 'list', orgs: [{ orgId: 'o2', name: 'SecureCo', includeChildren: true }], grantedAt: '2026-11-03T00:00:00.000Z', note: null, hasPasskey: false, hasTotp: true },
    ],
    supportSessions: [
      { id: 'ss-old', staffUserId: 'u-sam', staffName: 'Sam Lee', orgId: 'o3', orgName: 'Beta Stores', mode: 'impersonate', targetUserId: 'u3', targetName: 'Priya Shah', reason: 'Customer could not see camera 4', ticketRef: 'T-1182', writeAllowed: false, breakGlass: false, startedAt: '2026-12-21T09:00:00.000Z', expiresAt: '2026-12-21T09:30:00.000Z', endedAt: '2026-12-21T09:20:00.000Z', endedReason: 'ended' },
      { id: 'ss-live', staffUserId: 'u-sam', staffName: 'Sam Lee', orgId: 'o1', orgName: 'Acme', mode: 'enter', targetUserId: null, reason: 'Checking recorder health after the update', ticketRef: null, writeAllowed: true, breakGlass: false, startedAt: '2026-12-22T09:50:00.000Z', expiresAt: '2099-12-22T10:50:00.000Z', endedAt: null, endedReason: null },
    ],
    platformApprovals: [],
  };
}

function supportHandlers(state) {
  const healthOf = () => {
    const supers = state.staff.filter((s) => s.roleKey === 'super_admin');
    const warnings = [...(supers.length < 2 ? [{ code: 'TOO_FEW_SUPER_ADMINS', have: supers.length, need: 2 }] : []), { code: 'PASSKEYS_UNAVAILABLE', withPasskey: 0 }];
    return { superAdmins: supers.length, ok: supers.length >= 2, passkeysAvailable: false, warnings };
  };
  return [
    ['GET', /^api\/platform\/staff$/, () => ok({ items: state.staff, health: healthOf() })],
    ['POST', /^api\/platform\/staff$/, (m, body) => {
      if (state.staff.some((s) => s.email === body.email)) return fail(409, 'ALREADY_STAFF', 'This person is already staff.');
      if (body.email === 'nobody@example.com') return fail(404, 'NOT_FOUND', 'No active user has that email.');
      const s = { userId: `u-${body.email}`, email: body.email, displayName: body.email.split('@')[0], roleKey: body.roleKey, roleName: body.roleKey, orgScope: body.orgScope, orgs: (body.orgs ?? []).map((o) => ({ ...o, name: o.orgId })), hasPasskey: false, hasTotp: false };
      state.staff = [...state.staff, s];
      return ok(s, 201);
    }],
    ['PATCH', /^api\/platform\/staff\/([^/]+)$/, (m, body) => {
      const s = state.staff.find((x) => x.userId === decodeURIComponent(m[1]));
      if (!s) return fail(404, 'NOT_FOUND', 'Not found.');
      const next = { ...s, ...body };
      state.staff = state.staff.map((x) => (x === s ? next : x));
      return ok(next);
    }],
    ['DELETE', /^api\/platform\/staff\/([^/]+)$/, (m) => {
      state.staff = state.staff.filter((x) => x.userId !== decodeURIComponent(m[1]));
      return ok(undefined); // staff.js revoke returns nothing: { success: true } without data
    }],
    ['GET', /^api\/platform\/support-sessions$/, (m, b, init, query) => ok({
      items: state.supportSessions.filter((s) => query.get('live') !== 'true' || !s.endedAt), nextCursor: null })],
    ['POST', /^api\/platform\/support-sessions$/, (m, body) => startSupport(state, body)],
    ['GET', /^api\/platform\/orgs\/([^/]+)\/members$/, (m, b, init, query) => orgMembers(state, query)],
  ];
}

const MEMBERS_PAGE = 100;

/** GET /api/platform/orgs/:id/members as org-members.js answers it: flat, staff left out, ?q&limit, truncated. */
function orgMembers(state, query) {
  const q = (query.get('q') ?? '').toLowerCase();
  const limit = Number(query.get('limit')) || state.membersPage || MEMBERS_PAGE;
  const staff = new Set(state.staff.map((s) => s.userId));
  const found = state.members.filter((x) => !staff.has(x.user.id)
    && (!q || x.user.name.toLowerCase().includes(q) || x.user.email.toLowerCase().includes(q)));
  const items = found.slice(0, limit).map((x) => ({ userId: x.user.id, name: x.user.name, email: x.user.email,
    roleKey: x.role?.key ?? null, roleName: x.role?.name ?? '', status: x.status }));
  return ok({ items, truncated: found.length > limit });
}

const issue = (path, message) => fail(400, 'VALIDATION', 'Some details are not valid.', { issues: [{ path, message }] });

/** The approval gate as approvals.js and break-glass.js run it (202 {approvalRequestId, existing, expiresAt}: a day to answer). */
function supportGate(state, body) {
  const required = state.platformOrgs.find((o) => o.id === body.orgId)?.security?.supportApprovalRequired === true;
  if (body.breakGlass) {
    if (!required) return { refused: issue('breakGlass', 'This org does not require approval.') };
    if (!state.platformPerms.includes('platform.breakGlass')) return { refused: fail(403, 'PERMISSION_DENIED', 'You can\'t do that here.') };
    if (body.reason.trim().length < 30) return { refused: issue('reason', 'Give a reason of at least 30 characters.') };
    if (body.minutes > 60) return { refused: issue('minutes', 'Break-glass lasts at most 60 minutes.') };
    return { breakGlass: true };
  }
  if (!required) return {};
  const covers = (a) => a.orgId === body.orgId && a.mode === body.mode && a.targetUserId === (body.targetUserId ?? null) && body.minutes <= a.minutes;
  if (body.approvalRequestId) {
    const a = state.platformApprovals.find((x) => x.id === body.approvalRequestId);
    if (!a || a.status !== 'approved' || !covers(a)) return { refused: fail(409, 'APPROVAL_INVALID', 'This approval is not valid for this request (used, expired or different).') };
    a.status = 'used';
    return {};
  }
  const same = state.platformApprovals.find((a) => a.status === 'pending' && covers(a) && a.minutes === body.minutes);
  if (same) return { pending: { approvalRequestId: same.id, existing: true, expiresAt: same.expiresAt } };
  const made = { id: `ar-p${++state.nextId}`, orgId: body.orgId, mode: body.mode, targetUserId: body.targetUserId ?? null, minutes: body.minutes, status: 'pending',
    expiresAt: new Date(NOW + APPROVAL_PENDING_MS).toISOString() };
  state.platformApprovals.push(made);
  return { pending: { approvalRequestId: made.id, existing: false, expiresAt: made.expiresAt } };
}

function startSupport(state, body) {
  if (!body.reason || body.reason.length < 10) return issue('reason', 'Give a reason.');
  const gate = supportGate(state, body);
  if (gate.refused) return gate.refused;
  if (gate.pending) return ok(gate.pending, 202);
  const o = state.platformOrgs.find((x) => x.id === body.orgId);
  const session = { id: `ss${++state.nextId}`, staffUserId: 'u-ana@example.com', staffName: 'Ana Khan', orgId: body.orgId, orgName: o?.name, mode: body.mode,
    targetUserId: body.targetUserId ?? null, reason: body.reason, ticketRef: body.ticketRef ?? null, writeAllowed: false, breakGlass: gate.breakGlass === true,
    startedAt: '2026-12-22T10:00:00.000Z', expiresAt: new Date(Date.parse('2026-12-22T10:00:00Z') + body.minutes * 60e3).toISOString(), endedAt: null, endedReason: null };
  state.supportSessions = [session, ...state.supportSessions];
  return ok({ session }, 201);
}

const PROTECTED = new Set(['moreyeahs']);

/** DELETE /api/platform/orgs/:id and …/restore, as org-deletion.js answers them. */
function deletionHandlers(state, withOrg) {
  const put = (o, next) => { state.platformOrgs = state.platformOrgs.map((x) => (x.id === o.id ? next : x)); return ok(next); };
  return [
    ['DELETE', /^api\/platform\/orgs\/([^/]+)$/, withOrg((o, m, body) => {
      if (o.kind === 'platform') return fail(403, 'PROTECTED_ORG', 'The platform organisation cannot be deleted.');
      if (PROTECTED.has(o.slug) && body.confirmProtected !== true) return fail(409, 'CONFIRMATION_REQUIRED', 'This organisation is protected. Confirm again to delete it.', { protected: true });
      if (body.confirmSlug !== o.slug) return issue('confirmSlug', 'Type the org\'s slug to confirm.');
      if (!body.reason || body.reason.trim().length < 3) return issue('reason', 'Give a reason.');
      if (o.status === 'pending_deletion') return fail(409, 'ALREADY_PENDING', 'This organisation is already being deleted.');
      const customers = state.platformOrgs.filter((c) => c.parentOrgId === o.id).length;
      if (customers) return fail(409, 'HAS_CUSTOMERS', 'Move or delete its customer orgs first.', { customerOrgs: customers });
      return put(o, { ...o, status: 'pending_deletion', deletionDueAt: '2027-01-21T10:00:00.000Z' });
    })],
    ['POST', /^api\/platform\/orgs\/([^/]+)\/restore$/, withOrg((o, m, body) => {
      if (o.status !== 'pending_deletion') return fail(409, 'NOT_PENDING', 'This organisation is not being deleted.');
      if (!body.reason || body.reason.trim().length < 3) return issue('reason', 'Give a reason.');
      return put(o, { ...o, status: 'active', deletionDueAt: null });
    })],
  ];
}

const switchedOff = (state) => state.killSwitches.filter((s) => !s.enabled).map((s) => s.featureKey);

/** An org's entitlements as the server computes them (a child's under its parent's). */
function entitlementsOf(state, o) {
  const parent = o.parentOrgId ? entitlementsOf(state, state.platformOrgs.find((p) => p.id === o.parentOrgId)) : null;
  return computeEntitlements({
    org: o, now: NOW, planFeatures: state.plans[o.planKey].values, switchedOff: switchedOff(state), parent,
    overrides: (state.overrides[o.id] ?? []).map((x) => ({ ...x, limitValue: x.limit })),
  });
}

const usageOf = (state, o) => ({
  recorders: o.id === 'o1' ? 2 : 1, cameras: o.id === 'o1' ? 12 : 4, members: 3,
  customerOrgs: state.platformOrgs.filter((c) => c.parentOrgId === o.id).length,
});

function listItem(state, o) {
  return { ...o, parentName: state.platformOrgs.find((p) => p.id === o.parentOrgId)?.name ?? null, usage: usageOf(state, o) };
}

function orgDetail(state, o) {
  const ent = entitlementsOf(state, o);
  const used = usageOf(state, o);
  const pair = (name, key) => [name, { used: used[name] ?? 0, limit: ent.get(key)?.enabled ? ent.get(key).limit : 0 }];
  return { ...o, usage: Object.fromEntries([pair('recorders', 'limit.recorders'), pair('cameras', 'limit.cameras'),
    pair('members', 'limit.members'), pair('customerOrgs', 'limit.customerOrgs')]) };
}

function entitlementRows(state, o) {
  const ent = entitlementsOf(state, o);
  const plan = state.plans[o.planKey].values;
  const overrides = new Map((state.overrides[o.id] ?? []).map((x) => [x.featureKey, x]));
  return FEATURE_KEYS.map((key) => {
    const x = overrides.get(key);
    return { key, plan: plan.get(key) ?? { enabled: false, limit: FEATURES[key].kind === 'limit' ? 0 : null },
      override: x ? { enabled: x.enabled, limit: x.limit ?? null, reason: x.reason, expiresAt: x.expiresAt ?? null } : null,
      effective: { ...ent.get(key) } };
  });
}

const blocked = (r) => fail(409, r.code, 'That feature can\'t be turned on here.', { blocker: r.blocker, blockedBy: r.blockedBy });
const confirmFirst = (r) => fail(409, 'CONFIRMATION_REQUIRED', 'Other features change with this one. Confirm to apply all of them.', { changes: r.changes });

function setOverride(state, o, key, body) {
  if (!body.reason || body.reason.trim().length < 3) return fail(400, 'VALIDATION', 'Give a reason.');
  const list = state.overrides[o.id] ?? [];
  if (FEATURES[key].kind === 'limit') {
    state.overrides[o.id] = [...list.filter((x) => x.featureKey !== key), { featureKey: key, enabled: true, limit: body.limit, reason: body.reason, expiresAt: body.expiresAt ?? null }];
    return ok({ orgId: o.id, writes: [{ key, on: true, limit: body.limit }] });
  }
  const parent = o.parentOrgId ? entitlementsOf(state, state.platformOrgs.find((p) => p.id === o.parentOrgId)) : null;
  const ceiling = ceilingFor({ orgKind: o.kind, switchedOff: switchedOff(state), parent });
  const result = planToggle({ current: entitlementsOf(state, o), key, on: body.on, ceiling });
  if (!result.ok) return blocked(result);
  if (result.needsConfirmation && body.confirm !== true) return confirmFirst(result);
  const writes = [{ key, on: body.on }, ...result.changes.map((c) => ({ key: c.key, on: c.on }))];
  const keys = new Set(writes.map((w) => w.key));
  state.overrides[o.id] = [...list.filter((x) => !keys.has(x.featureKey)),
    ...writes.map((w) => ({ featureKey: w.key, enabled: w.on, reason: body.reason, expiresAt: body.expiresAt ?? null }))];
  return ok({ orgId: o.id, writes });
}

function setPlanSwitch(state, planKey, key, body) {
  const plan = state.plans[planKey];
  if (!plan) return fail(404, 'NOT_FOUND', 'Not found.');
  if (FEATURES[key].kind === 'limit') {
    // As src/platform/features.js: {limit} sets a number (null: no limit); {on:false} is Off; {on:true} is refused.
    if (Object.hasOwn(body, 'limit')) {
      plan.values.set(key, { enabled: true, limit: body.limit ?? null });
      return ok({ planKey, featureKey: key, limit: body.limit ?? null });
    }
    if (body.on !== false) return invalid([{ path: 'on', message: 'Turn a limit on by setting its number.' }]);
    plan.values.set(key, { enabled: false, limit: null });
    return ok({ planKey, featureKey: key, on: false, changes: [] });
  }
  const ceiling = ceilingFor({ orgKind: planKey === 'internal' ? 'platform' : 'business' });
  const result = planToggle({ current: plan.values, key, on: body.on, ceiling });
  if (!result.ok) return blocked(result);
  if (result.needsConfirmation && body.confirm !== true) return confirmFirst(result);
  [{ key, on: body.on }, ...result.changes].forEach((c) => plan.values.set(c.key, { enabled: c.on, limit: null }));
  return ok({ planKey, featureKey: key, on: body.on, changes: result.changes });
}

function listOrgs(state, query) {
  const q = (query.get('q') ?? '').toLowerCase();
  const items = state.platformOrgs.filter((o) => (!q || o.name.toLowerCase().includes(q) || o.slug.includes(q))
    && ['kind', 'status'].every((f) => !query.get(f) || o[f] === query.get(f))
    && (!query.get('plan') || o.planKey === query.get('plan')));
  const limit = Number(query.get('limit')) || state.orgsPage || 50;
  const start = Number(query.get('cursor') ?? 0);
  const next = start + Math.min(limit, state.orgsPage ?? limit);
  return ok({ items: items.slice(start, next).map((o) => listItem(state, o)), nextCursor: next < items.length ? String(next) : null });
}

/** The handlers, as [method, pattern, (match, body, init, query) => answer]. */
export function platformHandlers(state) {
  const find = (id) => state.platformOrgs.find((o) => o.id === id);
  const withOrg = (fn) => (m, ...rest) => (find(m[1]) ? fn(find(m[1]), m, ...rest) : fail(404, 'NOT_FOUND', 'Not found.'));
  return [
    ...supportHandlers(state),
    ...deletionHandlers(state, withOrg),
    ['GET', /^api\/features$/, () => ok({ items: FEATURE_KEYS.filter((k) => !FEATURES[k].platformOnly).map((k) => ({ ...FEATURES[k] })) })],
    ['GET', /^api\/platform\/orgs$/, (m, b, init, query) => listOrgs(state, query)],
    ['GET', /^api\/platform\/orgs\/([^/]+)$/, withOrg((o) => ok(orgDetail(state, o)))],
    ['PATCH', /^api\/platform\/orgs\/([^/]+)$/, withOrg((o, m, body) => {
      if (o.kind === 'platform') return fail(400, 'VALIDATION', 'The platform organisation cannot be changed here.');
      if (body.plan && !state.plans[body.plan]) return fail(400, 'VALIDATION', 'Unknown plan.');
      const next = { ...o, ...(body.plan ? { planKey: body.plan } : {}), ...(body.status ? { status: body.status } : {}) };
      state.platformOrgs = state.platformOrgs.map((x) => (x.id === o.id ? next : x));
      return ok(next);
    })],
    ['GET', /^api\/platform\/features$/, () => ok({
      features: FEATURE_KEYS.map((k) => ({ ...FEATURES[k] })),
      plans: PLAN_KEYS.map((k) => ({ key: k, name: state.plans[k].name, description: state.plans[k].description, isBuiltin: true,
        values: Object.fromEntries(state.plans[k].values) })),
      killSwitches: state.killSwitches,
    })],
    ['PUT', /^api\/platform\/plans\/([^/]+)\/features\/([^/]+)$/, (m, body) => setPlanSwitch(state, m[1], m[2], body)],
    ['PUT', /^api\/platform\/switches\/([^/]+)$/, (m, body) => {
      if (!FEATURES[m[1]]) return fail(404, 'NOT_FOUND', 'Not found.');
      if (!body.reason || body.reason.trim().length < 3) return fail(400, 'VALIDATION', 'Give a reason.');
      state.killSwitches = [...state.killSwitches.filter((s) => s.featureKey !== m[1]), { featureKey: m[1], enabled: body.enabled, reason: body.reason, changedAt: '2026-12-22T10:00:00.000Z' }];
      return ok({ featureKey: m[1], enabled: body.enabled });
    }],
    ['GET', /^api\/platform\/orgs\/([^/]+)\/entitlements$/, withOrg((o) => ok(entitlementRows(state, o)))],
    ['PUT', /^api\/platform\/orgs\/([^/]+)\/overrides\/([^/]+)$/, withOrg((o, m, body) => (FEATURES[m[2]] ? setOverride(state, o, m[2], body) : fail(404, 'NOT_FOUND', 'Not found.')))],
    ['DELETE', /^api\/platform\/orgs\/([^/]+)\/overrides\/([^/]+)$/, withOrg((o, m) => {
      const list = state.overrides[o.id] ?? [];
      if (!list.some((x) => x.featureKey === m[2])) return fail(404, 'NOT_FOUND', 'Not found.');
      state.overrides[o.id] = list.filter((x) => x.featureKey !== m[2]);
      return noContent(); // platform-routes.js: 204
    })],
  ];
}
