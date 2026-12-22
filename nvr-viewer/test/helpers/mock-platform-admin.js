// The platform console's org admin routes for the org mock (spec §12.4, §12.9), shaped as src/platform/orgs.js
// and src/web/audit-routes.js answer them: POST /api/platform/orgs (a new org and its Owner's invitation),
// PATCH /api/platform/orgs/:id with plan, status or parentId (moving under an integrator), and
// GET /api/platform/audit. For UI tests only; nothing under public/ imports it.
import { fail, ok } from './mock-envelope.js';

const SLUG = /^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/;
const UUIDISH = /^[A-Za-z0-9_-]{1,64}$/;
const invalid = (path, message) => fail(400, 'VALIDATION', message, { issues: [{ path, message }] });
const denied = (message = 'You do not have permission to do that.') => fail(403, 'PERMISSION_DENIED', message);

/** What the admin routes add to the mock's state. */
export function platformAdminState() {
  return {
    staffScope: 'all', // the caller's staff scope: 'all' or 'list' (list scopes can't place an org at the top level)
    platformAudit: Array.from({ length: 30 }, (_, i) => ({
      id: `pa${i}`, at: new Date(Date.parse('2026-12-22T10:00:00Z') - i * 3_600_000).toISOString(),
      actor: i % 4 === 1 ? { kind: 'staff', label: 'Sam Lee' } : { kind: 'user', label: 'Ana Khan' },
      action: ['platform.org.update', 'platform.org.create', 'support.session_started', 'auth.sign_in'][i % 4],
      outcome: i % 5 === 3 ? 'failure' : 'success',
      resource: { type: 'org', id: i % 2 ? 'o3' : 'o1', name: i % 2 ? 'Beta Stores' : 'Acme' },
      ip: '198.51.100.7', details: { reason: `Event ${i}` }, orgId: i % 2 ? 'o3' : 'o1',
    })),
  };
}

/** The customer-org limit of an integrator's plan (null: no limit). */
const customerLimit = (state, parent) => state.plans[parent.planKey]?.values.get('limit.customerOrgs')?.limit ?? null;

/** As orgs.js requireParent: a top-level integrator with room for one more. Returns an answer, or null when fine. */
function checkParent(state, parentId) {
  const parent = state.platformOrgs.find((o) => o.id === parentId);
  if (!parent) return fail(404, 'NOT_FOUND', 'Not found.');
  if (parent.kind !== 'integrator' || parent.parentOrgId) return invalid('parentId', 'Only an integrator can have customer orgs.');
  const limit = customerLimit(state, parent);
  const used = state.platformOrgs.filter((o) => o.parentOrgId === parent.id && o.status !== 'pending_deletion').length;
  if (limit !== null && used + 1 > limit) return fail(409, 'LIMIT_REACHED', 'Your plan\'s limit has been reached.', { limit, used });
  return null;
}

function checkPlan(state, plan) {
  if (plan === 'internal') return invalid('plan', 'This plan is the platform\'s own.');
  return state.plans[plan] ? null : invalid('plan', 'Unknown plan.');
}

const CREATE_KEYS = new Set(['name', 'slug', 'kind', 'plan', 'parentId', 'ownerEmail']);

function createOrg(state, body) {
  const extra = Object.keys(body).find((k) => !CREATE_KEYS.has(k));
  if (extra) return invalid(extra, 'Unrecognized key.');
  if (typeof body.name !== 'string' || !body.name.trim() || body.name.trim().length > 100) return invalid('name', 'Too small: expected string to have >=1 characters');
  if (!SLUG.test(body.slug ?? '')) return invalid('slug', 'Lower-case letters, digits and dashes, 3 to 40.');
  if (!['personal', 'business', 'integrator'].includes(body.kind)) return invalid('kind', 'Invalid option.');
  if (!/^[^@\s]+@[^@\s]+$/.test(body.ownerEmail ?? '')) return invalid('ownerEmail', 'Invalid email address');
  if (body.kind === 'integrator' && body.parentId) return invalid('parentId', 'An integrator is always top-level.');
  if (!body.parentId && state.staffScope !== 'all') return denied('Only staff who cover every org can place an org at the top level.');
  const refused = checkPlan(state, body.plan) ?? (body.parentId ? checkParent(state, body.parentId) : null);
  if (refused) return refused;
  if (state.platformOrgs.some((o) => o.slug === body.slug)) return fail(409, 'NAME_TAKEN', 'That name is already taken.');
  const id = `o${100 + (state.nextId += 1)}`;
  const org = { id, slug: body.slug, name: body.name.trim(), kind: body.kind, planKey: body.plan, status: 'active',
    parentOrgId: body.parentId ?? null, security: {}, createdAt: '2026-12-22T10:00:00.000Z', deletionDueAt: null };
  state.platformOrgs = [...state.platformOrgs, org];
  const invitation = { id: `inv-${id}`, email: body.ownerEmail, link: `http://nvr.test/#/invite?token=owner_invite_${id}_0123456789abcdef`, expiresAt: '2026-12-29T10:00:00.000Z' };
  return ok({ org, invitation }, 201);
}

const UPDATE_KEYS = new Set(['plan', 'status', 'parentId', 'reason']);

/** As orgs.js update: plan, status and parent, with the checks in the server's order. */
function updateOrg(state, o, body) {
  const extra = Object.keys(body).find((k) => !UPDATE_KEYS.has(k));
  if (extra) return invalid(extra, 'Unrecognized key.');
  if (body.plan === undefined && body.status === undefined && body.parentId === undefined) return invalid('', 'Nothing to change.');
  if (body.reason !== undefined && (typeof body.reason !== 'string' || body.reason.trim().length < 3 || body.reason.length > 300)) return invalid('reason', 'Give a reason of 3 to 300 characters.');
  if (body.status !== undefined && !['active', 'suspended'].includes(body.status)) return invalid('status', 'Invalid option.');
  if (body.parentId !== undefined && body.parentId !== null && !UUIDISH.test(body.parentId)) return invalid('parentId', 'Invalid UUID');
  if (o.kind === 'platform') return invalid('', 'The platform organisation cannot be changed here.');
  if (o.status === 'pending_deletion') return invalid('', 'This organisation is being deleted.');
  if (body.parentId && o.kind !== 'personal' && o.kind !== 'business') return invalid('parentId', 'Only a personal or business org can move under an integrator.');
  const refused = body.plan !== undefined ? checkPlan(state, body.plan) : null;
  if (refused) return refused;
  const moves = body.parentId !== undefined && (body.parentId ?? null) !== o.parentOrgId;
  if (moves && !body.parentId && state.staffScope !== 'all') return denied('Only staff who cover every org can place an org at the top level.');
  const parentRefused = moves && body.parentId ? checkParent(state, body.parentId) : null;
  if (parentRefused) return parentRefused;
  const next = { ...o, ...(body.plan ? { planKey: body.plan } : {}), ...(body.status ? { status: body.status } : {}),
    ...(moves ? { parentOrgId: body.parentId ?? null } : {}) };
  state.platformOrgs = state.platformOrgs.map((x) => (x.id === o.id ? next : x));
  state.lastOrgUpdate = { id: o.id, body };
  return ok(next);
}

/** GET /api/platform/audit: the org audit's filters and paging, with orgId on each item. */
function platformAudit(state, query) {
  const limit = Number(query.get('limit') ?? 50);
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return invalid('limit', 'Too big: expected number to be <=200');
  const action = query.get('action');
  const actor = (query.get('actor') ?? '').toLowerCase();
  const from = Date.parse(query.get('from') ?? '');
  const to = Date.parse(query.get('to') ?? '');
  const items = state.platformAudit.filter((e) => (!action || e.action.startsWith(action))
    && (!actor || e.actor.label.toLowerCase().includes(actor))
    && (!Number.isFinite(from) || Date.parse(e.at) >= from) && (!Number.isFinite(to) || Date.parse(e.at) < to));
  const start = Number(query.get('cursor') ?? 0);
  const page = items.slice(start, start + limit);
  return ok({ items: page, nextCursor: start + limit < items.length ? String(start + limit) : null });
}

/** The handlers, as [method, pattern, (match, body, init, query) => answer]; they go before mock-platform.js's. */
export function platformAdminHandlers(state) {
  const find = (id) => state.platformOrgs.find((o) => o.id === id);
  const can = (perm) => state.platformPerms.includes(perm);
  return [
    ['POST', /^api\/platform\/orgs$/, (m, body) => (can('platform.orgs.manage') ? createOrg(state, body) : denied())],
    ['PATCH', /^api\/platform\/orgs\/([^/]+)$/, (m, body) => {
      if (!can('platform.orgs.manage')) return denied();
      const o = find(m[1]);
      return o ? updateOrg(state, o, body) : fail(404, 'NOT_FOUND', 'Not found.');
    }],
    ['GET', /^api\/platform\/audit$/, (m, b, init, query) => (can('platform.audit.read') ? platformAudit(state, query) : denied())],
  ];
}
