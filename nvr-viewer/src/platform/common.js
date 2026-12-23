// What every platform service shares (spec §11): the staff actor, platform authorisation through the policy
// engine, the privileged transaction, audit and notification sinks. Platform services work across orgs, so
// they run in db.system('platform-console') (each module gets its own capability from the composition root)
// and authorise with platformCan()/platformCanForOrg() themselves, so a route cannot forget.
//
// Errors are the tenancy services' TenancyError (src/tenancy/errors.js): one envelope mapping for routes.

import { z } from 'zod';
import { platformCan, platformCanForOrg, staffHolds } from '../policy/platform.js';
import { TenancyError, fromDeny } from '../tenancy/errors.js';

/**
 * @typedef {{ principal: import('../policy/can.js').Principal, ctx: import('../policy/can.js').PolicyContext }} StaffActor
 *   A signed-in staff user (principal.staff from platform_staff), outside any support session.
 * @typedef {{ orgId: string|null, action: string, outcome?: 'success'|'denied'|'failure', resourceType?: string,
 *   resourceId?: string, actorUserId?: string|null, actorKind?: 'staff'|'impersonation'|'system',
 *   platformVisible?: boolean, supportSessionId?: string|null, requestId?: string|null,
 *   details?: Record<string, unknown> }} PlatformAuditEntry
 * @typedef {{ write: (entry: PlatformAuditEntry, q?: import('../db/tx.js').Queryable) => Promise<void>|void }} Audit
 * @typedef {{ to: string, template: string, params?: Record<string, unknown> }} Notice
 * @typedef {{ enqueue: (q: import('../db/tx.js').Queryable, notice: Notice) => Promise<unknown> }} Notify
 *   The email outbox (src/identity/email/outbox.js) fits this shape.
 * @typedef {{ sys: import('../db/tx.js').SystemDb, audit?: Audit, notify?: Notify }} PlatformDeps
 */

/** Addresses no new org may take: the JSON migration's target org and the platform org. */
export const RESERVED_ORG_SLUGS = Object.freeze(['moreyeahs', 'platform']);

/** A new org's address (both the platform console and integrators make orgs). */
export const orgSlug = z.string()
  .regex(/^[a-z0-9][a-z0-9-]{1,38}[a-z0-9]$/, 'Lower-case letters, digits and dashes, 3 to 40.')
  .refine((s) => !RESERVED_ORG_SLUGS.includes(s), 'That address is reserved. Choose another.');

/** The default sinks until the audit module and the email templates are wired in: they do nothing. */
export const NO_AUDIT = Object.freeze({ write: async () => {} });
export const NO_NOTIFY = Object.freeze({ enqueue: async () => {} });

/** The services that make orgs need the org keys: an org is never made without its data key. */
export function checkOrgKeys(deps) {
  if (typeof deps.orgKeys?.createForOrg !== 'function') throw new TypeError('a service that makes orgs needs orgKeys');
}

/** @param {PlatformDeps} deps */
export function checkPlatformDeps(deps) {
  // Only that a capability object is present: the source guard allows system() solely as a direct call.
  if (deps?.sys === null || typeof deps?.sys !== 'object') throw new TypeError('platform services need a system capability');
  if (deps.audit !== undefined && typeof deps.audit?.write !== 'function') throw new TypeError('audit must have write()');
  if (deps.notify !== undefined && typeof deps.notify?.enqueue !== 'function') throw new TypeError('notify must have enqueue()');
}

/** @param {StaffActor} actor */
function checkActor(actor) {
  if (!actor?.principal || !Number.isFinite(actor?.ctx?.now)) throw new TypeError('platform: a staff actor is required');
}

/**
 * Throws unless the platform permission is allowed: platform-wide, or on one org (then the staff member's
 * org scope must cover it: an org outside it is NOT_FOUND).
 * @param {StaffActor} actor
 * @param {string} perm
 * @param {{ id: string, parentOrgId?: string|null } | null} [org]
 */
export function requirePlatform(actor, perm, org = null) {
  checkActor(actor);
  const d = org ? platformCanForOrg(actor.principal, perm, org, actor.ctx) : platformCan(actor.principal, perm, actor.ctx);
  if (!d.allow) throw fromDeny(d);
}

/**
 * For reads behind a sensitive permission (the staff list, live support sessions): holding it is enough;
 * the step-up is asked only for changes.
 * @param {StaffActor} actor
 * @param {string} perm
 */
export function requireHolds(actor, perm) {
  checkActor(actor);
  const p = actor.principal;
  if (p.kind !== 'user' || p.support?.mode === 'impersonate' || !staffHolds(p.staff, perm)) {
    throw new TenancyError('PERMISSION_DENIED');
  }
}

/** @param {StaffActor} actor @returns {string|null} */
export const staffIdOf = (actor) => actor.principal.userId ?? null;

/**
 * Writes one audit entry, platform-visible, in the caller's transaction.
 * @param {PlatformDeps} deps
 * @param {StaffActor} actor
 * @param {import('../db/tx.js').Queryable} q
 * @param {PlatformAuditEntry} entry
 */
export async function platformAudit(deps, actor, q, entry) {
  await (deps.audit ?? NO_AUDIT).write({
    outcome: 'success', actorKind: 'staff', platformVisible: true, ...entry,
    actorUserId: staffIdOf(actor), requestId: actor.ctx.requestId ?? null,
  }, q);
}

/**
 * Queues a notice (an email) in the caller's transaction, so it is sent only if the change commits.
 * @param {PlatformDeps} deps
 * @param {import('../db/tx.js').Queryable} q
 * @param {Notice} notice
 */
export async function notify(deps, q, notice) {
  await (deps.notify ?? NO_NOTIFY).enqueue(q, notice);
}

const ORG_COLUMNS = `id, slug, name, kind, plan_key, status, parent_org_id, security, created_at,
  deletion_due_at`;

/**
 * @typedef {{ id: string, slug: string, name: string, kind: string, planKey: string, status: string,
 *   parentOrgId: string|null, security: Record<string, unknown>, createdAt: string, deletionDueAt: string|null }} OrgRow
 */
/** @returns {OrgRow} */
export function toOrg(r) {
  return Object.freeze({ id: r.id, slug: r.slug, name: r.name, kind: r.kind, planKey: r.plan_key, status: r.status,
    parentOrgId: r.parent_org_id ?? null, security: r.security ?? {},
    createdAt: r.created_at instanceof Date ? r.created_at.toISOString() : r.created_at,
    deletionDueAt: r.deletion_due_at instanceof Date ? r.deletion_due_at.toISOString() : r.deletion_due_at ?? null });
}

/**
 * One org by id, or NOT_FOUND (a malformed id is not found either).
 * @param {import('../db/tx.js').Queryable} q
 * @param {string} orgId
 * @param {{ lock?: boolean }} [options]
 * @returns {Promise<OrgRow>}
 */
export async function readOrg(q, orgId, { lock = false } = {}) {
  if (typeof orgId !== 'string' || !UUID.test(orgId)) throw new TenancyError('NOT_FOUND');
  const { rows } = await q.query(`select ${ORG_COLUMNS} from app.orgs where id = $1${lock ? ' for update' : ''}`, [orgId]);
  if (!rows[0]) throw new TenancyError('NOT_FOUND');
  return toOrg(rows[0]);
}

/**
 * Bumps what a staff member's scope covers, so capability documents reload: platform_state for scope
 * 'all', else each listed org (and, with include_children, its customer orgs).
 * @param {import('../db/tx.js').Queryable} q
 * @param {Array<{ orgScope: string, orgs: Array<{ orgId: string, includeChildren: boolean }> }>} scopes
 */
export async function bumpScopes(q, scopes) {
  if (scopes.some((s) => s?.orgScope === 'all')) {
    await q.query('update app.platform_state set version = version + 1');
    return;
  }
  const listed = scopes.flatMap((s) => s?.orgs ?? []);
  if (listed.length === 0) return;
  await q.query(`update app.orgs set policy_version = policy_version + 1 where id = any($1::uuid[])
    or parent_org_id = any($2::uuid[])`, [listed.map((o) => o.orgId),
    listed.filter((o) => o.includeChildren).map((o) => o.orgId)]);
}

/**
 * The staff member's org scope as an SQL condition: every org, or the listed ones (and their customer orgs
 * where include_children). Pushes its parameters onto `params`.
 * @param {import('../policy/platform.js').StaffScope|undefined} staff
 * @param {unknown[]} params
 * @param {string} idColumn e.g. 'o.id'
 * @param {string} parentColumn e.g. 'o.parent_org_id'
 * @returns {string}
 */
export function scopeSql(staff, params, idColumn, parentColumn) {
  if (staff?.orgScope === 'all') return 'true';
  const entries = [...(staff?.orgs?.entries() ?? [])];
  params.push(entries.map(([id]) => id), entries.filter(([, children]) => children).map(([id]) => id));
  return `(${idColumn} = any($${params.length - 1}::uuid[]) or ${parentColumn} = any($${params.length}::uuid[]))`;
}

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export { ORG_COLUMNS };

/** A refusal with its own status (codes the tenancy error table does not know). */
export const refuse = (code, status, details, message) => new TenancyError(code, { status, details, message });
