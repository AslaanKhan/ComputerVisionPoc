// The platform console's routes for the org mock (spec §12.4; UI contract §12.9), for UI tests only. The
// catalogue, plans, entitlements and the dependent-switch planner are the server's own modules
// (src/features), so the mock refuses and cascades exactly as the server does.
import { FEATURES, FEATURE_KEYS } from '../../src/features/catalogue.js';
import { PLANS, PLAN_KEYS } from '../../src/features/plans.js';
import { computeEntitlements } from '../../src/features/entitlements.js';
import { ceilingFor, planToggle } from '../../src/features/dependencies.js';
import { fail, ok } from './mock-envelope.js';

const NOW = Date.parse('2026-12-22T10:00:00Z');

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
      org('o4', 'Gamma Retail', 'business', 'business', { parentOrgId: 'o2', status: 'suspended' }),
      org('o9', 'NVR Platform', 'platform', 'internal'),
    ],
    overrides: { o3: [{ featureKey: 'recordings.export', enabled: true, reason: 'Trial for December', expiresAt: '2027-01-31T00:00:00.000Z' }] },
    killSwitches: [],
  };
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
    plan.values.set(key, { enabled: true, limit: body.limit ?? null });
    return ok({ planKey, featureKey: key, limit: body.limit ?? null });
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
  return ok({ items: items.map((o) => listItem(state, o)), nextCursor: null });
}

/** The handlers, as [method, pattern, (match, body, init, query) => answer]. */
export function platformHandlers(state) {
  const find = (id) => state.platformOrgs.find((o) => o.id === id);
  const withOrg = (fn) => (m, ...rest) => (find(m[1]) ? fn(find(m[1]), m, ...rest) : fail(404, 'NOT_FOUND', 'Not found.'));
  return [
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
      return ok({ orgId: o.id, featureKey: m[2] });
    })],
  ];
}
