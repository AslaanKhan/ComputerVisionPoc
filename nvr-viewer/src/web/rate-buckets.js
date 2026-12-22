// In-memory token buckets for the routes that reach a recorder (PTZ, the camera list): cheap enough for
// 20 requests a second, unlike the sign-in throttle's database windows (identity/throttle.js). One process
// serves the app, so memory is where these counts belong; a restart simply starts every bucket full.
import { fail } from './http-utils.js';

/** How many keys a set of buckets remembers before it forgets the least recently used. */
export const MAX_BUCKET_KEYS = 10_000;

/**
 * @param {{ perSecond: number, burst: number, now?: () => number, maxKeys?: number }} options
 *   burst: requests allowed at once; perSecond: how fast spent ones come back
 * @returns {{ take: (key: string) => { allowed: boolean, retryAfter: number }, size: () => number }}
 *   retryAfter: whole seconds until the next request would be allowed (0 when allowed)
 */
export function createRateBuckets({ perSecond, burst, now = Date.now, maxKeys = MAX_BUCKET_KEYS }) {
  if (!(perSecond > 0) || !(burst >= 1)) throw new TypeError('a rate bucket needs perSecond > 0 and burst >= 1');
  /** key -> { tokens, at } ; Map order is least recently used first. */
  const buckets = new Map();

  function take(key) {
    const t = now();
    const was = buckets.get(key);
    const tokens = was ? Math.min(burst, was.tokens + ((t - was.at) / 1000) * perSecond) : burst;
    buckets.delete(key);
    if (tokens < 1) {
      buckets.set(key, { tokens, at: t });
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((1 - tokens) / perSecond)) };
    }
    buckets.set(key, { tokens: tokens - 1, at: t });
    if (buckets.size > maxKeys) buckets.delete(buckets.keys().next().value);
    return { allowed: true, retryAfter: 0 };
  }

  return Object.freeze({ take, size: () => buckets.size });
}

/**
 * Whose bucket a request spends: a user (whichever session), an API key, a guest's own session, else the
 * caller's address (no sign-in).
 * @param {{ principal?: object, ip?: string|null }} context @returns {string}
 */
export function rateKeyOf(context) {
  const p = context?.principal ?? {};
  if (p.kind === 'user' && p.userId) return `user:${p.userId}`;
  if (p.kind === 'apiKey' && p.apiKey?.id) return `apiKey:${p.apiKey.id}`;
  if (p.kind === 'guest') return `guest:${p.sessionId ?? p.shareLink?.id ?? ''}`;
  return `ip:${context?.ip ?? ''}`;
}

/**
 * Spends one request of `key`; when the bucket is empty, answers 429 RATE_LIMITED with Retry-After.
 * @param {{ setHeader?: Function }} res @param {ReturnType<typeof createRateBuckets>} buckets @param {string} key
 * @returns {boolean} true when it answered (the caller stops)
 */
export function refusedOverRate(res, buckets, key) {
  const verdict = buckets.take(key);
  if (verdict.allowed) return false;
  if (typeof res.setHeader === 'function') res.setHeader('Retry-After', String(verdict.retryAfter));
  fail(res, 429, 'Too many requests. Wait a moment, then try again.', { code: 'RATE_LIMITED' });
  return true;
}
