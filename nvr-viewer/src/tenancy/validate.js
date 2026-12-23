// Shared input checks for the tenancy services (zod): ids, IP ranges, time zones.

import { isIP } from 'node:net';
import { z } from 'zod';
import { networkOf } from '../policy/cidr.js';

/** At most this many ranges in an org IP list or a grant's ipAllow. */
export const MAX_IP_RANGES = 32;

/**
 * An id, always in lower case as the database and the policy engine write it: ids are compared with === and
 * kept in jsonb. Use what parseInput returns, never the text that came in.
 */
export const uuid = z.uuid().toLowerCase();

/**
 * Is `s` an IPv4 or IPv6 address, or such an address with a prefix length in range (10.0.0.0/8)?
 * Host bits are not checked here: cidrList refuses them (networkOf), with the network that was meant.
 * @param {string} s
 * @returns {boolean}
 */
export function isCidr(s) {
  const [addr, prefix, extra] = s.split('/');
  const version = isIP(addr);
  if (version === 0 || extra !== undefined) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (version === 4 ? 32 : 128);
}

/** A non-empty list of addresses or ranges (an empty list would allow nowhere: say null for "anywhere"). */
export const cidrList = z.array(z.string().trim().refine(isCidr, { message: 'Not an IP address or range.' })
  .superRefine((s, ctx) => {
    const network = networkOf(s);
    if (network) ctx.addIssue({ code: 'custom', message: `Use the network address, for example ${network}.` });
  }))
  .min(1, { message: 'Give at least one address, or clear the list.' }).max(MAX_IP_RANGES);

const ZONE_NAME = /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/;

/**
 * Is `tz` an IANA time zone this runtime knows? Intl.supportedValuesOf('timeZone') lists only canonical
 * names (Asia/Calcutta, not Asia/Kolkata), so the zone is tried instead, which accepts the aliases too.
 * @param {string} tz
 * @returns {boolean}
 */
export function isTimeZone(tz) {
  if (typeof tz !== 'string' || !ZONE_NAME.test(tz)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz }); // eslint-disable-line no-new
    return true;
  } catch {
    return false;
  }
}

export const timeZone = z.string().refine(isTimeZone, { message: 'Not a known time zone.' });
