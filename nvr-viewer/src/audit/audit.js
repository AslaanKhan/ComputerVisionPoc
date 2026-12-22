// The audit sink every lane writes through (spec §3.12, §9.1): createAudit({db}).write(entry, q).
// With q, the row is part of the caller's transaction (it commits or rolls back with the change). Without
// one (sign-in events, which have no org transaction), it is written in a short tenant transaction of its
// own: the insert policy lets nvr_app write rows of no org, or of the org it names.
//
// shouldAudit() tells access.js (WEB) which requests write a row: every write permission (success,
// failure or denial), and of the reads only downloads, evidence, support sessions (any kind) and guest links.

import { getPermission } from '../policy/permissions.js';
import { toAuditRow } from './entry.js';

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

/**
 * @typedef {{ write: (entry: Record<string, any>, q?: import('../db/tx.js').Queryable) => Promise<void> }} Audit
 */

/**
 * @param {{ db: import('../db/tx.js').Db }} deps
 * @returns {Audit}
 */
export function createAudit({ db } = /** @type {any} */ ({})) {
  if (!db || typeof db.tenant !== 'function') throw new TypeError('the audit log needs a db with tenant()');
  return Object.freeze({
    async write(entry, q) {
      const row = toAuditRow(entry);
      if (q) {
        await q.query(INSERT, paramsOf(row));
        return;
      }
      const requestId = row.request_id && REQUEST_ID.test(row.request_id) ? row.request_id : null;
      await db.tenant({ userId: null, orgIds: row.org_id ? [row.org_id] : [], requestId },
        (tq) => tq.query(INSERT, paramsOf(row)));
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
