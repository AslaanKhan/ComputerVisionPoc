// One audit entry, as any lane hands it in, turned into an audit_events row (spec §3.12, §11.2-§11.3).
// The lanes write slightly different shapes; all are accepted:
//   tenancy/platform: { orgId, action, outcome, resourceType, resourceId, actorUserId?, actorKind?,
//                       platformVisible?, supportSessionId?, requestId?, details?, principal?, ip? }
//   identity:         { action, outcome: 'allowed'|'denied'|<status>, userId, ip, ...extras }
//   web (access.js):  { principal, orgId, action, outcome, resourceType, resourceId, ip, userAgent, requestId }
// Extra keys go into details. The actor comes from the principal when given: staff entering an org and
// impersonation are platform-visible, so the one row shows in the org's log AND the platform's (§11.2).

import { cleanIp, clip, redactDetails } from './redact.js';

const ACTION = /^[a-z][a-z_]*(\.[a-z_]+)+$/;

/**
 * The action as the log stores it (lower case, like migration 0010's check). A route's row is named after its
 * permission, and a few permissions are camelCase (apiKeys.manage, shareLinks.manage, grants.crossOrg,
 * recorders.approveCertificate): each hump becomes `_` + its lower-case letter. Nothing else changes, so a
 * malformed name is still refused.
 * @param {unknown} action @returns {unknown}
 */
export function actionOf(action) {
  return typeof action === 'string' ? action.replace(/([a-z0-9])([A-Z])/g, (_, before, hump) => `${before}_${hump.toLowerCase()}`) : action;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OUTCOMES = Object.freeze({ success: 'success', allowed: 'success', done: 'success', ok: 'success',
  denied: 'denied', failure: 'failure', failed: 'failure', error: 'failure' });
/** An identity status that is a step of a sign-in, not its result: kept in details. */
const STATUS = /^[a-z][a-z_]{0,40}$/;

/** The entry keys that are columns (or are read for them); anything else is a detail. */
const KNOWN = new Set(['orgId', 'action', 'outcome', 'resourceType', 'resourceId', 'actorUserId', 'userId',
  'actorKind', 'actorLabel', 'platformVisible', 'sessionId', 'supportSessionId', 'apiKeyId', 'requestId', 'ip',
  'userAgent', 'details', 'principal']);
const SUPPORT_KINDS = new Set(['staff', 'impersonation']);
const KINDS = new Set(['user', 'staff', 'impersonation', 'api_key', 'guest', 'system']);

const uuidOrNull = (v) => (typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null);

/** What the principal says about the actor. */
function fromPrincipal(p) {
  if (!p || typeof p !== 'object') return {};
  if (p.kind === 'apiKey') return { actorKind: 'api_key', apiKeyId: p.apiKey?.id };
  if (p.kind === 'guest') return { actorKind: 'guest', extra: { shareLinkId: p.shareLink?.id ?? null } };
  if (p.kind === 'legacy') return { actorKind: 'system' };
  const base = { actorUserId: p.userId, sessionId: p.sessionId };
  if (p.support?.mode === 'impersonate') {
    return { ...base, actorKind: 'impersonation', supportSessionId: p.support.id,
      extra: { targetUserId: p.support.targetUserId ?? null } };
  }
  // An integrator's own people in a customer org (PLAT, T7.1): not platform staff, so the customer's log only.
  if (p.support?.via === 'integrator') {
    return { ...base, actorKind: 'user', supportSessionId: p.support.id,
      extra: { via: 'integrator', parentOrgId: p.support.parentOrgId ?? null } };
  }
  if (p.support?.mode === 'enter') return { ...base, actorKind: 'staff', supportSessionId: p.support.id };
  return { ...base, actorKind: 'user' };
}

function outcomeOf(outcome) {
  if (outcome === undefined || outcome === null) return { outcome: 'success' };
  if (Object.hasOwn(OUTCOMES, outcome)) return { outcome: OUTCOMES[outcome] };
  if (typeof outcome === 'string' && STATUS.test(outcome)) return { outcome: 'success', status: outcome };
  throw new TypeError('audit: unknown outcome');
}

/**
 * @typedef {{ org_id: string|null, platform_visible: boolean, actor_kind: string, actor_user_id: string|null,
 *   actor_label: string|null, session_id: string|null, support_session_id: string|null, api_key_id: string|null,
 *   action: string, outcome: string, resource_type: string|null, resource_id: string|null, ip: string|null,
 *   user_agent: string|null, request_id: string|null, details: Record<string, unknown> }} AuditRow
 */

/**
 * @param {Record<string, any>} entry
 * @returns {AuditRow}  throws TypeError on a malformed action or outcome (a programming error)
 */
export function toAuditRow(entry) {
  const action = actionOf(entry?.action);
  if (typeof action !== 'string' || !ACTION.test(action)) {
    throw new TypeError('audit: the action must look like "thing.verb"');
  }
  const p = fromPrincipal(entry.principal);
  const { outcome, status } = outcomeOf(entry.outcome);
  const actorUserId = uuidOrNull(entry.actorUserId ?? entry.userId ?? p.actorUserId);
  const kind = entry.actorKind ?? p.actorKind ?? (actorUserId ? 'user' : 'system');
  if (!KINDS.has(kind)) throw new TypeError('audit: unknown actor kind');
  const orgId = uuidOrNull(entry.orgId);
  const extras = Object.fromEntries(Object.entries(entry).filter(([k, v]) => !KNOWN.has(k) && v !== undefined));
  const details = redactDetails({ ...extras, ...(p.extra ?? {}), ...(status ? { status } : {}), ...(entry.details ?? {}) });
  return {
    org_id: orgId,
    // Staff and impersonation rows show in both logs; a row with no org shows only in the platform's.
    platform_visible: entry.platformVisible === true || SUPPORT_KINDS.has(kind) || orgId === null,
    actor_kind: kind,
    actor_user_id: actorUserId,
    actor_label: clip(entry.actorLabel, 120),
    session_id: uuidOrNull(entry.sessionId ?? p.sessionId),
    support_session_id: uuidOrNull(entry.supportSessionId ?? p.supportSessionId),
    api_key_id: uuidOrNull(entry.apiKeyId ?? p.apiKeyId),
    action,
    outcome,
    resource_type: clip(entry.resourceType, 40),
    resource_id: entry.resourceId === undefined || entry.resourceId === null ? null : clip(String(entry.resourceId), 200),
    ip: cleanIp(entry.ip),
    user_agent: clip(entry.userAgent, 300),
    request_id: clip(entry.requestId, 128),
    details,
  };
}
