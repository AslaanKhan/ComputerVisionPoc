// An integrator's customer routes for the org mock (spec §6a, §12.9 "An integrator's customers"), shaped as
// src/web/integrator-routes.js, src/platform/integrators.js and src/platform/fleet.js answer them. The
// integrator is o2 (SecureCo, the integrator plan); its customers start as o1 (Acme, business) and o3
// (Beta Stores, pro). Entitlements come from the real plans and dependency planner, so "within your own
// plan" is checked as the server checks it. For UI tests only; nothing under public/ imports it.
import { FEATURES, FEATURE_KEYS } from '../../src/features/catalogue.js';
import { PLANS } from '../../src/features/plans.js';
import { computeEntitlements } from '../../src/features/entitlements.js';
import { ceilingFor, planToggle } from '../../src/features/dependencies.js';
import { fail, invalid, noContent, ok, schemaInvalid } from './mock-envelope.js';

export const INTEGRATOR = 'o2';
const NOW = Date.parse('2026-12-22T10:00:00Z');
const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const RESERVED = new Set(['moreyeahs', 'platform']);
const EMAIL = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
/** The limits a customer's plan is compared on (integrators.js CAPPED_LIMITS). */
const CAPPED = FEATURE_KEYS.filter((k) => FEATURES[k].kind === 'limit' && k !== 'limit.customerOrgs');

const NOT_AN_INTEGRATOR = fail(409, 'NOT_AN_INTEGRATOR', 'Only an integrator has customer orgs.');
const NOT_FOUND = fail(404, 'NOT_FOUND', 'Not found.');

/** The customers' extra state: who each is, its usage, its recorders' health, and the overrides set. */
export function customersState() {
  return {
    customerIds: ['o1', 'o3'],
    customerInfo: {
      o1: { slug: 'acme', usage: { recorders: 2, cameras: 12, members: 6 },
        health: { recorders: 2, online: 1, offline: 1, cameras: 12, lastSeenAt: '2026-12-22T09:55:00.000Z' } },
      o3: { slug: 'beta-stores', usage: { recorders: 1, cameras: 4, members: 2 },
        health: { recorders: 1, online: 1, offline: 0, cameras: 4, lastSeenAt: '2026-12-22T09:58:00.000Z' } },
    },
    childOverrides: {}, // orgId -> [{ featureKey, enabled, limit?, reason, expiresAt, byPlatform? }]
    invited: [],
  };
}

const planOf = (o) => o.plan ?? 'business';
const maxOf = (e) => (!e || e.enabled === false ? 0 : (e.limit ?? null));

/** The integrator's own entitlements (its plan, no overrides). */
export const integratorEntitlements = () => computeEntitlements({ org: { kind: 'integrator', planKey: 'integrator', status: 'active' }, now: NOW });

function childEntitlements(state, id) {
  const o = state.orgs[id];
  const overrides = (state.childOverrides[id] ?? []).map((x) => ({ ...x, limitValue: x.limit ?? null }));
  return computeEntitlements({ org: { kind: o.kind, planKey: planOf(o), status: 'active', parentOrgId: INTEGRATOR }, now: NOW,
    overrides, parent: integratorEntitlements() });
}

/** The capability document's features and limits for the integrator, as capabilities.js builds them. */
export function integratorCaps() {
  const features = {};
  const limits = {};
  for (const [key, e] of integratorEntitlements()) {
    if (e.source === 'platformOnly') continue;
    if (FEATURES[key].kind === 'limit') limits[key] = { max: e.enabled ? e.limit : 0 };
    else features[key] = e.enabled;
  }
  return { features, limits };
}

/** integrators.js limitsAboveParent: the plan's limits above the integrator's own. */
function limitsAbove(planKey) {
  const own = integratorEntitlements();
  const plan = new Map(PLANS[planKey].features);
  return CAPPED.flatMap((key) => {
    const yours = maxOf(own.get(key));
    const given = maxOf(plan.get(key));
    return yours !== null && (given === null || given > yours) ? [{ key, name: FEATURES[key].name, plan: given, yours }] : [];
  });
}

function createIssues(body) {
  const name = String(body.name ?? '').trim();
  const slug = String(body.slug ?? '');
  return [
    !name ? { path: 'name', message: 'This is required.' } : name.length > 100 ? { path: 'name', message: 'Use at most 100 characters.' } : null,
    !SLUG.test(slug) ? { path: 'slug', message: 'Lower-case letters, digits and dashes, 3 to 40.' }
      : RESERVED.has(slug) ? { path: 'slug', message: 'That address is reserved. Choose another.' } : null,
    ['business', 'personal'].includes(body.kind) ? null : { path: 'kind', message: 'Choose one of the offered values.' },
    body.plan ? null : { path: 'plan', message: 'This is required.' },
    EMAIL.test(String(body.ownerEmail ?? '')) ? null : { path: 'ownerEmail', message: 'Type a valid email address.' },
  ].filter(Boolean);
}

function createChild(state, body) {
  const issues = createIssues(body);
  if (issues.length) return schemaInvalid(issues);
  if (body.plan === 'internal') return schemaInvalid([{ path: 'plan', message: 'This plan is the platform\'s own.' }]);
  if (!PLANS[body.plan]) return schemaInvalid([{ path: 'plan', message: 'Unknown plan.' }]);
  const max = state.customerMax ?? integratorEntitlements().get('limit.customerOrgs').limit;
  if (max !== null && state.customerIds.length >= max) return fail(409, 'LIMIT_REACHED', 'Your plan\'s limit has been reached.', { limit: max });
  const above = limitsAbove(body.plan);
  if (above.length) {
    return fail(409, 'ABOVE_PARENT', 'This plan gives more than your own plan has. Choose a smaller plan, or ask us to raise your limits.', { limits: above });
  }
  if (Object.values(state.customerInfo).some((c) => c.slug === body.slug)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
  const id = `o${++state.nextId + 10}`;
  state.orgs[id] = { id, name: body.name.trim(), kind: body.kind, plan: body.plan, status: 'active' };
  state.customerIds = [...state.customerIds, id];
  state.customerInfo[id] = { slug: body.slug, usage: { recorders: 0, cameras: 0, members: 0 }, health: { recorders: 0, online: 0, offline: 0, cameras: 0, lastSeenAt: null } };
  const invitation = { id: `inv-${id}`, email: body.ownerEmail.toLowerCase(), link: `http://nvr.test/#/invite?token=owner_invite_${id}_0123456789abcdef`,
    expiresAt: '2026-12-29T10:00:00.000Z' };
  state.invited.push(invitation);
  return ok({ org: { ...state.orgs[id], slug: body.slug, parentOrgId: INTEGRATOR, planKey: body.plan }, invitation }, 201);
}

/** integrators.js setChildOverride: checkOverrideInput, the parent's ceiling, platform-set features. */
function setOverride(state, childId, key, body) {
  const reason = String(body.reason ?? '').trim();
  if (reason.length < 3) return schemaInvalid([{ path: 'reason', message: 'Use at least 3 characters.' }]);
  if (!FEATURES[key]) return schemaInvalid([{ path: 'featureKey', message: 'Unknown feature.' }]);
  const kind = FEATURES[key].kind;
  if ((kind === 'switch') !== (body.on !== undefined) || (kind === 'limit') !== (body.limit !== undefined)) {
    return kind === 'switch' ? invalid([{ path: 'on', message: 'Choose On or Off for this switch.' }]) : invalid([{ path: 'limit', message: 'Give a number, or no limit.' }]);
  }
  if (body.expiresAt && Date.parse(body.expiresAt) <= Date.now()) return invalid([{ path: 'expiresAt', message: 'Pick a date that hasn\'t passed.' }]);
  if (!state.customerIds.includes(childId)) return NOT_FOUND;
  let writes;
  if (kind === 'limit') {
    const own = integratorEntitlements().get(key);
    if (own && (own.enabled === false || (own.limit !== null && (body.limit === null || body.limit > own.limit)))) {
      return fail(409, 'ABOVE_PARENT', 'You cannot give more than your own plan has.', { limit: own.enabled === false ? 0 : own.limit });
    }
    writes = [{ key, on: true, limit: body.limit }];
  } else {
    const ceiling = ceilingFor({ orgKind: state.orgs[childId].kind, parent: integratorEntitlements() });
    const result = planToggle({ current: childEntitlements(state, childId), key, on: body.on, ceiling });
    if (!result.ok) return fail(409, result.code, 'The request was refused.', { blocker: result.blocker, blockedBy: result.blockedBy });
    if (result.needsConfirmation && body.confirm !== true) {
      return fail(409, 'CONFIRMATION_REQUIRED', 'Other features change with this one. Confirm to apply all of them.', { changes: result.changes });
    }
    writes = [{ key, on: body.on }, ...result.changes.map((c) => ({ key: c.key, on: c.on }))];
  }
  const list = state.childOverrides[childId] ?? [];
  const byPlatform = list.filter((x) => x.byPlatform && writes.some((w) => w.key === x.featureKey)).map((x) => x.featureKey);
  if (byPlatform.length) return fail(409, 'SET_BY_PLATFORM', 'Platform support set this; ask them to change it.', { features: byPlatform });
  const keys = new Set(writes.map((w) => w.key));
  state.childOverrides[childId] = [...list.filter((x) => !keys.has(x.featureKey)),
    ...writes.map((w) => ({ featureKey: w.key, enabled: w.on, limit: w.limit ?? null, reason, expiresAt: body.expiresAt ?? null }))];
  return ok({ orgId: childId, writes });
}

function clearOverride(state, childId, key) {
  if (!state.customerIds.includes(childId)) return NOT_FOUND;
  const list = state.childOverrides[childId] ?? [];
  const found = list.find((x) => x.featureKey === key);
  if (found?.byPlatform) return fail(409, 'SET_BY_PLATFORM', 'Platform support set this; ask them to change it.', { features: [key] });
  if (!found) return NOT_FOUND;
  state.childOverrides[childId] = list.filter((x) => x !== found);
  return noContent();
}

/** fleet.js: customers.manage, health.view and the integrator's health.fleet; health null without health.recorder. */
function fleet(state) {
  if (!state.orgPerms.includes('health.view')) return fail(403, 'PERMISSION_DENIED', 'You do not have permission to do that.');
  const items = state.customerIds.map((id) => {
    const o = state.orgs[id];
    const info = state.customerInfo[id];
    const healthOn = childEntitlements(state, id).get('health.recorder')?.enabled === true;
    return { org: { id, slug: info.slug, name: o.name, status: o.status, plan: planOf(o) }, recorders: info.usage.recorders,
      health: healthOn ? { ...info.health } : null };
  });
  const counted = items.filter((i) => i.health);
  const sum = (k) => (counted.some((i) => i.health[k] === null) ? null : counted.reduce((n, i) => n + i.health[k], 0));
  return ok({ items, totals: { orgs: items.length, recorders: items.reduce((n, i) => n + i.recorders, 0),
    online: sum('online'), offline: sum('offline'), cameras: sum('cameras') } });
}

/** @param {object} state the org mock's state (orgs, orgPerms and the fields above) */
export function customerHandlers(state) {
  const mine = (m) => m[1] === INTEGRATOR;
  return [
    // GET …/children answers a list of {org: {…, plan}, usage} (integrator-routes.js childView).
    ['GET', /^api\/orgs\/(o\d+)\/children$/, (m) => (mine(m) ? ok(state.customerIds.map((id) => ({
      org: { ...state.orgs[id], slug: state.customerInfo[id]?.slug, parentOrgId: INTEGRATOR }, usage: { ...state.customerInfo[id]?.usage },
    }))) : NOT_AN_INTEGRATOR)],
    ['POST', /^api\/orgs\/(o\d+)\/children$/, (m, body) => (mine(m) ? createChild(state, body) : NOT_AN_INTEGRATOR)],
    ['PUT', /^api\/orgs\/(o\d+)\/children\/(o\d+)\/overrides\/([^/]+)$/, (m, body) => (mine(m)
      ? setOverride(state, m[2], decodeURIComponent(m[3]), body) : NOT_AN_INTEGRATOR)],
    ['DELETE', /^api\/orgs\/(o\d+)\/children\/(o\d+)\/overrides\/([^/]+)$/, (m) => (mine(m)
      ? clearOverride(state, m[2], decodeURIComponent(m[3])) : NOT_AN_INTEGRATOR)],
    ['GET', /^api\/orgs\/(o\d+)\/fleet$/, (m) => (mine(m) ? fleet(state) : NOT_AN_INTEGRATOR)],
  ];
}
