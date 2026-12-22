// The request context (user-management spec §9.1): who is asking (the principal), the policy
// snapshot they are judged against, and the request's address and id. Until sign-in exists
// (NVR_APP_AUTH=off, spec §2.2) every request is the legacy principal on the legacy snapshot.
import { randomUUID } from 'node:crypto';
import { can } from '../policy/can.js';
import { legacySnapshot } from './legacy-snapshot.js';
import { clientIp } from './client-ip.js';

/** @type {Readonly<import('../policy/can.js').Principal>} The local admin of JSON mode and auth off. */
export const LEGACY_PRINCIPAL = Object.freeze({ kind: 'legacy' });

/**
 * @typedef {Readonly<{ principal: import('../policy/can.js').Principal,
 *   snap: import('../policy/can.js').PolicySnapshot, ip: string, requestId: string, now: number,
 *   can: (perm: string, res: import('../policy/tree.js').ResourceRef|null) => import('../policy/decision.js').Decision }>}
 *   RequestContext
 */

/**
 * @param {{ features?: import('./legacy-snapshot.js').LegacyFlags, now?: () => number,
 *   newRequestId?: () => string, ipOf?: (req: import('node:http').IncomingMessage) => string }} opts
 *   features: today's server flags (spec §9.2); ipOf: the client's address (client-ip.js; by default
 *   the socket's, as when no proxy is trusted)
 * @returns {{ snapshot: import('../policy/can.js').PolicySnapshot,
 *   forRequest: (req: import('node:http').IncomingMessage) => RequestContext }}
 */
export function createRequestContexts({ features = {}, now = Date.now, newRequestId = randomUUID, ipOf = (req) => clientIp(req) } = {}) {
  const snapshot = legacySnapshot({ ...features, now: now() });
  const forRequest = (req) => {
    const at = now();
    const ip = ipOf(req);
    const requestId = newRequestId();
    const policyCtx = Object.freeze({ now: at, ip, requestId });
    return Object.freeze({
      principal: LEGACY_PRINCIPAL, snap: snapshot, ip, requestId, now: at,
      can: (perm, res) => can(LEGACY_PRINCIPAL, perm, res, policyCtx, snapshot),
    });
  };
  return Object.freeze({ snapshot, forRequest });
}
