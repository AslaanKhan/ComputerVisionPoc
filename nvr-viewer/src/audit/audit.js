// The audit sink every lane writes through (spec §3.12, §9.1): createAudit({db, sys, current}).write(entry, q).
// With q, the row is part of the caller's transaction (it commits or rolls back with the change); the insert
// policy (migration 0033) holds a tenant q to its write org, and a platform-visible row there to a support
// session of that org. Without q, the row is written in a short transaction of its own:
//   - a row of no org (sign-in events, shown in the platform log only): through this module's system
//     capability (reason 'auth'), since the tenant role may not write it;
//   - a row of an org: in a tenant transaction for that org, allowed only when the org is in the scope of
//     the request being handled (`current`, request-scope.js), read-only scopes included (an audited read
//     writes its row). Never the row's own word for it: outside the caller's scope it is refused
//     (AuditScopeError), and code that has no request scope writes the row in its own system transaction.
//
// shouldAudit() tells access.js (WEB) which requests write a row: every write permission (success,
// failure or denial), and of the reads only downloads, evidence, support sessions (any kind) and guest links.

import { getPermission } from '../policy/permissions.js';
import { toAuditRow } from './entry.js';
import { currentScope } from '../web/request-scope.js';

/** Reads that are audited anyway (§9.1: "exports, downloads, evidence"). */
const AUDITED_READS = new Set(['exports.download', 'evidence.read', 'evidence.download']);

// The label is the actor's name at the time (§3.12); staff rows say so.
const INSERT = `insert into app.audit_events (org_id, platform_visible, actor_kind, actor_user_id, actor_label,
    session_id, support_session_id, api_key_id, action, outcome, resource_type, resource_id, ip, user_agent,
    request_id, details)
  values ($1, $2, $3, $4::uuid, coalesce($5, case $3
      when 'api_key' then (select 'API key: ' || k.name from app.api_keys k where k.id = $8::uuid)
      when 'guest' then 'Guest link'
      when 'system' then 'System'
      else (select u.display_name from app.users u where u.id = $4::uuid)
        || case when $3 in ('staff', 'impersonation') then ' (platform support)' else '' end
    end),
    $6, $7, $8::uuid, $9, $10, $11, $12, $13::inet, $14, $15, $16::jsonb)`;

/** @param {import('./entry.js').AuditRow} r */
const paramsOf = (r) => [r.org_id, r.platform_visible, r.actor_kind, r.actor_user_id, r.actor_label, r.session_id,
  r.support_session_id, r.api_key_id, r.action, r.outcome, r.resource_type, r.resource_id, r.ip, r.user_agent,
  r.request_id, JSON.stringify(r.details)];

const REQUEST_ID = /^[\x21-\x7e]{1,128}$/;

/** An org row written without a transaction, for an org outside the caller's scope (a programming error). */
export class AuditScopeError extends Error {
  constructor() {
    super('audit: an org row without a transaction must be for an org of the request\'s scope');
    this.name = 'AuditScopeError';
    this.code = 'AUDIT_SCOPE';
  }
}

/**
 * @typedef {{ write: (entry: Record<string, any>, q?: import('../db/tx.js').Queryable) => Promise<void> }} Audit
 */

/**
 * @param {{ db: import('../db/tx.js').Db, sys?: import('../db/tx.js').SystemDb|null,
 *   current?: () => ({ scope?: import('../web/context.js').DbScope }|undefined) }} deps
 *   sys: the capability of 'src/audit/audit.js' (rows of no org); without it they are refused.
 *   current: the scope of the request being handled (default: request-scope.js currentScope).
 * @returns {Audit}
 */
export function createAudit({ db, sys = null, current = currentScope } = /** @type {any} */ ({})) {
  if (!db || typeof db.tenant !== 'function') throw new TypeError('the audit log needs a db with tenant()');
  if (sys !== null && typeof sys?.system !== 'function') throw new TypeError('the audit capability must have system()');

  /** A row of no org: the platform log only, written by nvr_system. */
  function writeNoOrg(row) {
    if (!sys) throw new TypeError('audit: a row of no org needs the audit capability');
    return sys.system('auth', (q) => q.query(INSERT, paramsOf(row)));
  }

  /** A row of an org, in the caller's scope. */
  function writeInScope(row) {
    const scope = current()?.scope;
    if (!scope || !Array.isArray(scope.orgIds) || !scope.orgIds.includes(row.org_id)) throw new AuditScopeError();
    const requestId = row.request_id && REQUEST_ID.test(row.request_id) ? row.request_id : null;
    return db.tenant({ userId: scope.userId ?? null, orgIds: [row.org_id], writeOrgId: row.org_id, requestId },
      (q) => q.query(INSERT, paramsOf(row)));
  }

  return Object.freeze({
    async write(entry, q) {
      const row = toAuditRow(entry);
      if (q) {
        await q.query(INSERT, paramsOf(row));
        return;
      }
      await (row.org_id === null ? writeNoOrg(row) : writeInScope(row));
    },
  });
}

/**
 * Does this request write an audit row?
 * @param {{ perm: string, principal?: import('../policy/can.js').Principal }} input
 * @returns {boolean}
 */
export function shouldAudit({ perm, principal }) {
  // Someone in a support session (staff entering or impersonating, an integrator's people) is always seen.
  if (principal?.support || principal?.kind === 'guest') return true;
  return getPermission(perm).isWrite || AUDITED_READS.has(perm);
}
