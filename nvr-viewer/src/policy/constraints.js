// Is a right active now (spec §8.2)? A grant is active when:
//   1. valid_from <= now < valid_until (nulls are open ends);
//   2. its schedule matches now, in the schedule's time zone;
//   3. the client IP is in its ip_allow list, when it has one;
//   4. it is not revoked (rights.js skips revoked grants).
// An org with security.ipAllowlist applies the IP check to every source except platform staff.
// Restrictions apply even if the org has since lost the feature that let it set them: they only narrow.

import { ipInList } from './cidr.js';
import { scheduleState } from './schedule.js';
import { cleanLimit } from '../features/entitlements.js';

/**
 * @typedef {{ active: true, until: number|null, playbackMaxDays: number|null }
 *   | { active: false, code: 'OUTSIDE_VALIDITY'|'OUTSIDE_SCHEDULE'|'IP_NOT_ALLOWED', gone?: true }} SourceState
 *   until: when this source lapses (null: open); playbackMaxDays: its cap (null: none of its own);
 *   gone: its validity ended more than GONE_AFTER_MS ago, so can() treats it as never held.
 */

/** A grant, key or link whose validity ended longer ago than this is gone: it counts as never held. */
export const GONE_AFTER_MS = 30 * 86400e3;

const inactive = (code, extra = {}) => ({ active: false, code, ...extra });

/**
 * @param {unknown} value  ms, a Date or an ISO string
 * @returns {number}  NaN when unreadable
 */
export function toMs(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'string') return Date.parse(value);
  return value;
}

function hasValue(value) {
  return value !== null && value !== undefined;
}

/**
 * @param {{ validFrom?: unknown, validUntil?: unknown }} g
 * @param {number} now
 * @returns {{ ok: boolean, until: number|null }}
 */
export function validityState(g, now) {
  const from = hasValue(g.validFrom) ? toMs(g.validFrom) : -Infinity;
  const until = hasValue(g.validUntil) ? toMs(g.validUntil) : Infinity;
  // An unreadable bound (NaN) fails both comparisons: the grant is not valid.
  const ok = from <= now && now < until;
  return { ok, until: until === Infinity ? null : until };
}

/**
 * The org-wide IP rule: null when it passes, else the deny code. An empty list allows nowhere.
 * @param {{ security?: { ipAllowlist?: string[]|null } }} org
 * @param {string|undefined} ip
 * @returns {'IP_NOT_ALLOWED'|null}
 */
export function orgIpCode(org, ip) {
  const list = org.security?.ipAllowlist;
  return Array.isArray(list) && !ipInList(ip, list) ? 'IP_NOT_ALLOWED' : null;
}

/**
 * @param {{ source: string, grant: object|null }} source
 * @param {{ now: number, ip?: string }} ctx
 * @param {{ org: object }} snap
 * @returns {SourceState}
 */
export function evaluateSource(source, ctx, snap) {
  if (source.source !== 'staff' && orgIpCode(snap.org, ctx.ip)) return inactive('IP_NOT_ALLOWED');
  const g = source.grant;
  if (!g) return { active: true, until: source.until ?? null, playbackMaxDays: null };

  const validity = validityState(g, ctx.now);
  if (!validity.ok) {
    const gone = Number.isFinite(validity.until) && ctx.now - validity.until > GONE_AFTER_MS;
    return inactive('OUTSIDE_VALIDITY', gone ? { gone: true } : {});
  }
  let until = validity.until;
  if (hasValue(g.schedule)) {
    const sched = scheduleState(g.schedule, ctx.now);
    if (!sched.active) return inactive('OUTSIDE_SCHEDULE');
    until = until === null ? sched.until : Math.min(until, sched.until);
  }
  if (hasValue(g.ipAllow) && !ipInList(ctx.ip, g.ipAllow)) return inactive('IP_NOT_ALLOWED');
  return { active: true, until, playbackMaxDays: cleanLimit(g.playbackMaxDays ?? null) };
}
