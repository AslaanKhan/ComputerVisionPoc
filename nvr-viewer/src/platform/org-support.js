// T5.4: the org's side of support sessions (spec §11.2). An org sees who entered it (platform staff or its
// integrator's people) and can end a live session at once. Ending one needs support.approve, or Owner;
// seeing them also audit.read (spec §12.3).
//
// Runs as the org's own member (nvr_app, the tenant transaction): the database lets the org set only
// ended_at / ended_reason, and only on its own rows (policy ss_revoke). The staff member's auth session keeps
// its link; readSupport() ignores an ended session, so their next request is back in their own org.
//
// The audit row goes in the org's log; a platform session's end is platform-visible too, so staff see that
// the customer cut them off. An integrator's session stays in the customer's log only.

import { z } from 'zod';
import { authorize, audited, checkDeps, notFound, orgIdOf, runInOrg } from '../tenancy/actor.js';
import { parseInput } from '../tenancy/errors.js';
import { RETURNING, toView } from './support-sessions.js';

/** Any of these lets the org end support sessions; seeing them, also audit.read. Owner last: its refusal is the one given. */
const MANAGE = Object.freeze(['support.approve', 'org.owner']);
const READ = Object.freeze(['support.approve', 'audit.read', 'org.owner']);

const listSchema = z.strictObject({ live: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() });
const endSchema = z.strictObject({ reason: z.string().trim().max(500).optional() });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Passes when the actor holds any of the permissions; else throws the Owner refusal (support.approve may only be
 * missing from the plan, which would read as "upgrade" to someone who simply is not allowed).
 * @param {import('../tenancy/actor.js').Actor} actor
 * @param {readonly string[]} perms
 */
function requireAny(actor, perms) {
  let last;
  for (const perm of perms) {
    try {
      authorize(actor, perm);
      return;
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

/** What the org reads for a person without a display name (their email stays with the platform). */
const NO_NAME = Object.freeze({ staff: 'Support staff', target: 'A member' });

/**
 * The names of the staff members and the people viewed as, for the org's list. The org cannot read users
 * outside it (the staff member is not a member), so they are read with the platform-console capability, by
 * the ids of the org's own sessions only. Without the capability the fallbacks are given.
 * @param {{ system: Function }|undefined} sys @param {string[]} ids @returns {Promise<Map<string, string>>}
 */
async function namesOf(sys, ids) {
  if (!sys || ids.length === 0) return new Map();
  const { rows } = await sys.system('platform-console', (q) => q.query(
    `select id, nullif(display_name, '') as name from app.users where id = any($1::uuid[])`, [ids]));
  return new Map(rows.filter((r) => r.name).map((r) => [r.id, r.name]));
}

function withNames(view, names) {
  return Object.freeze({ ...view, staffName: names.get(view.staffUserId) ?? NO_NAME.staff,
    targetName: view.targetUserId ? names.get(view.targetUserId) ?? NO_NAME.target : null });
}

/**
 * @param {{ db: { tenant: Function }, audit?: { write: Function }, sys?: { system: Function } }} deps
 *   sys: the platform-console capability, to name the staff member and the person viewed as
 */
export function createOrgSupport(deps) {
  checkDeps(deps);
  return Object.freeze({
    /**
     * The org's support sessions, newest first; live: only those still running.
     * @param {import('../tenancy/actor.js').Actor} actor
     * @param {{ live?: boolean, limit?: number }} [input]
     */
    async list(actor, input = {}) {
      const body = parseInput(listSchema, input);
      requireAny(actor, READ);
      const now = new Date(actor.ctx.now).toISOString();
      return runInOrg(deps, actor, { write: false }, async (q) => {
        const { rows } = await q.query(`select ${RETURNING} from app.support_sessions where org_id = $1
            and ($2::boolean is not true or (ended_at is null and expires_at > $3::timestamptz))
          order by started_at desc, id desc limit $4`, [orgIdOf(actor), body.live === true, now, body.limit ?? 50]);
        return rows.map(toView);
      }).then(async (views) => {
        const ids = [...new Set(views.flatMap((v) => [v.staffUserId, v.targetUserId].filter(Boolean)))];
        const names = await namesOf(deps.sys, ids);
        return Object.freeze({ items: Object.freeze(views.map((v) => withNames(v, names))) });
      });
    },

    /**
     * Ends a live session in the actor's org (ended_reason 'revoked_by_org'). NOT_FOUND for another org's
     * session, an ended or an expired one: the same answer for all.
     * @param {import('../tenancy/actor.js').Actor} actor
     * @param {string} sessionId
     * @param {{ reason?: string }} [input]
     */
    async end(actor, sessionId, input = {}) {
      const body = parseInput(endSchema, input);
      requireAny(actor, MANAGE);
      if (typeof sessionId !== 'string' || !UUID.test(sessionId)) throw notFound();
      const now = new Date(actor.ctx.now).toISOString();
      return runInOrg(deps, actor, { write: true }, async (q) => {
        const { rows: [row] } = await q.query(`update app.support_sessions set ended_at = $3::timestamptz,
            ended_reason = 'revoked_by_org'
          where id = $1 and org_id = $2 and ended_at is null and expires_at > $3::timestamptz returning ${RETURNING}`,
        [sessionId, orgIdOf(actor), now]);
        if (!row) throw notFound();
        await audited(deps, actor, q, { action: 'support.session.end', resourceType: 'support_session', resourceId: row.id,
          supportSessionId: row.id, platformVisible: row.via !== 'integrator',
          details: { endedReason: 'revoked_by_org', via: row.via, staffUserId: row.staff_user_id, reason: body.reason ?? null } });
        return toView(row);
      });
    },
  });
}
