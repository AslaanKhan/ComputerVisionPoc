// Who is acting, and in which org (spec §9.1): the principal, the policy snapshot of the org being acted
// in, and the request context. Every tenancy service takes one, authorises with can() itself (so a route
// cannot forget), and runs its SQL inside db.tenant() with that org as the context.

import { can } from '../policy/can.js';
import { ORG_PERMISSION_KEYS } from '../policy/permissions.js';
import { TenancyError, fromDeny, rethrowDb } from './errors.js';

/**
 * @typedef {{
 *   principal: import('../policy/can.js').Principal,
 *   snapshot: import('../policy/can.js').PolicySnapshot,
 *   ctx: import('../policy/can.js').PolicyContext,
 * }} Actor
 */
/**
 * @typedef {{ write: (entry: AuditEntry, q?: import('../db/tx.js').Queryable) => Promise<void>|void }} Audit
 * @typedef {{ orgId: string, action: string, outcome?: 'success'|'denied'|'failure', resourceType?: string,
 *   resourceId?: string, actorUserId?: string|null, requestId?: string|null, details?: Record<string, unknown>,
 *   principal?: import('../policy/can.js').Principal, ip?: string|null }} AuditEntry
 *   principal: the audit module (src/audit) reads the actor kind and support session from it.
 */
/** @typedef {{ db: import('../db/tx.js').Db, audit?: Audit }} Deps */

/** The default audit sink until the audit module (T3.11) is wired in: writes nothing. */
export const NO_AUDIT = Object.freeze({ write: async () => {} });

/** Rights that are held even though using them now needs more (a fresh sign-in, or write elevation). */
const HELD_BUT_GATED = new Set(['STEP_UP_REQUIRED', 'SUPPORT_READ_ONLY']);

/** @param {Actor} actor */
export function orgIdOf(actor) {
  if (!actor?.snapshot?.org?.id || !actor.principal || !actor.ctx) throw new TypeError('tenancy: an actor is required');
  return actor.snapshot.org.id;
}

/** @param {Actor} actor @returns {import('../policy/tree.js').ResourceRef} */
export const orgRef = (actor) => ({ type: 'org', orgId: orgIdOf(actor) });

/**
 * Throws unless can() allows `perm` on `res` (default: the org itself).
 * @param {Actor} actor
 * @param {string} perm
 * @param {import('../policy/tree.js').ResourceRef} [res]
 */
export function authorize(actor, perm, res = orgRef(actor)) {
  const decision = can(actor.principal, perm, res, actor.ctx, actor.snapshot);
  if (!decision.allow) throw fromDeny(decision);
}

/**
 * Like authorize, for the first of several permissions that allows; refused with the first one's reason.
 * @param {Actor} actor @param {readonly string[]} perms
 */
export function authorizeAny(actor, perms, res = orgRef(actor)) {
  const decisions = perms.map((perm) => can(actor.principal, perm, res, actor.ctx, actor.snapshot));
  if (!decisions.some((d) => d.allow)) throw fromDeny(decisions[0]);
}

/** Who may read the members and roles lists: members.read, and those whose pickers need them (sharing, groups). */
export const LIST_PEOPLE_PERMS = Object.freeze(['members.read', 'grants.manage', 'groups.manage']);

/**
 * The org permissions the actor holds at a resource, as can() judges them (so only features the org is
 * entitled to). A permission that needs a fresh sign-in or write elevation still counts as held: holding
 * it is what delegation asks about.
 * @param {Actor} actor
 * @param {import('../policy/tree.js').ResourceRef} [res]
 * @returns {Set<string>}
 */
export function heldAt(actor, res = orgRef(actor)) {
  const held = new Set();
  for (const perm of ORG_PERMISSION_KEYS) {
    const d = can(actor.principal, perm, res, actor.ctx, actor.snapshot);
    if (d.allow || HELD_BUT_GATED.has(d.code)) held.add(perm);
  }
  return held;
}

/** @param {Actor} actor @returns {string|null} */
export const userIdOf = (actor) => actor.principal.userId ?? null;

/**
 * Runs fn in a tenant transaction for the actor's org; `write` makes that org the write org.
 * @template T
 * @param {Deps} deps
 * @param {Actor} actor
 * @param {{ write: boolean }} mode
 * @param {(q: import('../db/tx.js').Queryable) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export function inOrg(deps, actor, { write }, fn) {
  const orgId = orgIdOf(actor);
  const userId = userIdOf(actor);
  return deps.db.tenant({ userId, orgIds: [orgId], writeOrgId: write ? orgId : null,
    requestId: actor.ctx.requestId ?? null }, fn);
}

/**
 * inOrg, with the database's refusals (a unique name, the last-Owner rule checked at commit, a malformed
 * value) turned into service errors.
 * @template T
 * @param {Deps} deps
 * @param {Actor} actor
 * @param {{ write: boolean, unique?: Record<string, string> }} mode  unique: constraint name -> error code
 * @param {(q: import('../db/tx.js').Queryable) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runInOrg(deps, actor, { write, unique }, fn) {
  try {
    return await inOrg(deps, actor, { write }, fn);
  } catch (err) {
    if (err instanceof TenancyError) throw err;
    return rethrowDb(err, unique);
  }
}

/**
 * Records a successful change through the audit sink, in the same transaction.
 * @param {Deps} deps
 * @param {Actor} actor
 * @param {import('../db/tx.js').Queryable} q
 * @param {Omit<AuditEntry, 'orgId'|'actorUserId'|'requestId'>} entry
 */
export async function audited(deps, actor, q, entry) {
  await (deps.audit ?? NO_AUDIT).write({
    outcome: 'success', ...entry, orgId: orgIdOf(actor), principal: actor.principal, actorUserId: userIdOf(actor),
    ip: actor.ctx.ip ?? null, requestId: actor.ctx.requestId ?? null,
  }, q);
}

/** Checks the dependencies a service factory gets. @param {Deps} deps */
export function checkDeps(deps) {
  if (!deps?.db || typeof deps.db.tenant !== 'function') throw new TypeError('tenancy services need a db with tenant()');
  if (deps.audit !== undefined && typeof deps.audit?.write !== 'function') throw new TypeError('audit must have write()');
}

/** A NOT_FOUND for a row the actor cannot see or that does not exist (the same answer for both). */
export const notFound = () => new TenancyError('NOT_FOUND');
