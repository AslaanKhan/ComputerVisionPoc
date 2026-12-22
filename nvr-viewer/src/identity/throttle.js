// Sign-in throttling and rate limits (spec §10.7, ASVS V2.2.1 and V11).
//
// Sign-in counters live in app.login_throttle, one row per subject:
//   - 'acct:<user id>': failures in a row. 5 are free; after that each failure locks the account for
//     1, 2, 4 … minutes, at most 15 (locked_until). The count starts over after a successful sign-in or
//     a day without failures. There is never a permanent lock: a user can always reset the password.
//     An email that has no account gets the same treatment under 'acct:email:<sha256>', so the lock
//     itself never tells an attacker whether an account exists.
//   - 'ip:<v4 address>' or 'ip:<v6 /64>': failures in a fixed 15-minute window, 30 allowed.
//   - 'email:<sha256>': every sign-in attempt for that address (failed or not, existing or not) in a
//     fixed 15-minute window, 10 allowed.
// Raw email addresses never reach the table; client IPs do (they are in the session list anyway).
//
// Other endpoints use the fixed-window helper hit()/hitAll() over app.rate_limits (key, window start,
// count): an atomic upsert per request. prune() is the daily clean-up job's work.
//
// Everything runs through db.system('throttle') (SYSTEM_CALLERS: src/identity/throttle.js). Times come
// from an injectable clock so tests can step through windows.
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { plainAddress } from '../web/client-ip.js';

const MIN = 60_000;
const DAY = 24 * 60 * MIN;

/** The sign-in limits of spec §10.7. */
export const SIGN_IN_LIMITS = Object.freeze({
  accountFreeFailures: 5,
  accountBaseDelayMs: MIN,
  accountMaxDelayMs: 15 * MIN,
  accountResetMs: DAY,
  notifyOwnerAt: 10,
  ipFailures: 30,
  ipWindowMs: 15 * MIN,
  emailAttempts: 10,
  emailWindowMs: 15 * MIN,
});

const MAX_KEY = 200;
const MIN_WINDOW_MS = 1000;
const MAX_WINDOW_MS = 7 * DAY;
/** Rate-limit windows are at most a week long; prune keeps two weeks to be safe. */
const RATE_LIMIT_KEEP_MS = 2 * MAX_WINDOW_MS;
const MAX_DOUBLINGS = 20;

/**
 * @typedef {{ allowed: true } | { allowed: false, retryAfter: number, reason: 'account'|'ip'|'email' }} SignInVerdict
 * @typedef {{ key: string, limit: number, windowMs: number }} RateRule
 * @typedef {{ allowed: boolean, count: number, retryAfter: number }} RateVerdict
 */

/** Whole seconds for a Retry-After header: rounded up, at least 1. @param {number} ms @returns {number} */
export const retryAfterSeconds = (ms) => Math.max(1, Math.ceil(ms / 1000));

const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** @param {unknown} email @returns {string} the address as the users table compares it (citext) */
export const normalizeEmail = (email) => String(email ?? '').normalize('NFKC').trim().toLowerCase();

/** The 8 groups of an IPv6 address as numbers, or null. @param {string} ip */
function ipv6Groups(ip) {
  let text = ip;
  const tail = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (tail) {
    const v4 = tail[1].split('.').map(Number);
    text = `${text.slice(0, tail.index)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const [head, rest] = text.split('::');
  const left = head ? head.split(':') : [];
  const right = rest ? rest.split(':') : [];
  const fill = text.includes('::') ? 8 - left.length - right.length : 0;
  const groups = [...left, ...Array(Math.max(0, fill)).fill('0'), ...right];
  return groups.length === 8 ? groups.map((g) => parseInt(g, 16)) : null;
}

/**
 * The throttle subject of a client address: IPv4 as is, IPv6 by its /64 (one customer line usually
 * holds a whole /64, so per-address counting would be trivial to dodge).
 * @param {unknown} ip @returns {string}
 */
export function ipSubject(ip) {
  const plain = plainAddress(ip).replace(/%.*$/, '');
  const kind = isIP(plain);
  if (kind === 4) return `ip:${plain}`;
  if (kind !== 6) return 'ip:unknown';
  const groups = ipv6Groups(plain.toLowerCase());
  if (!groups) return 'ip:unknown';
  return `ip:${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`;
}

/** @param {unknown} email @returns {string} 'email:<sha256 of the normalised address>' */
export const emailSubject = (email) => `email:${sha256(normalizeEmail(email))}`;

/**
 * The per-account subject; an email without an account gets a stand-in of the same shape.
 * @param {string|null|undefined} userId @param {unknown} [email] @returns {string|null}
 */
export function accountSubject(userId, email) {
  if (userId) return `acct:${userId}`;
  if (email) return `acct:${emailSubject(email)}`;
  return null;
}

/** @param {RateRule} rule */
function checkRule(rule) {
  const ok = rule && typeof rule.key === 'string' && rule.key.length > 0 && rule.key.length <= MAX_KEY
    && Number.isInteger(rule.limit) && rule.limit > 0
    && Number.isInteger(rule.windowMs) && rule.windowMs >= MIN_WINDOW_MS && rule.windowMs <= MAX_WINDOW_MS;
  if (!ok) throw new TypeError('a rate rule needs a key (1-200 characters), a positive limit and a window of 1 s to 7 days');
}

const iso = (t) => new Date(t).toISOString();
const msOf = (value) => (value == null ? null : new Date(value).getTime());

// One fixed-window counter in login_throttle: a new window starts when the old one is over.
const BUMP_WINDOW = `insert into app.login_throttle (subject, failures, window_start, last_failure_at)
  values ($1, 1, $2::timestamptz, $2::timestamptz)
  on conflict (subject) do update set
    failures = case when app.login_throttle.window_start <= $2::timestamptz - make_interval(secs => $3)
      then 1 else app.login_throttle.failures + 1 end,
    window_start = case when app.login_throttle.window_start <= $2::timestamptz - make_interval(secs => $3)
      then $2::timestamptz else app.login_throttle.window_start end,
    last_failure_at = $2::timestamptz
  returning failures, window_start`;

// Failures in a row for an account; the count starts over after a quiet day.
const BUMP_ACCOUNT = `insert into app.login_throttle (subject, failures, window_start, last_failure_at)
  values ($1, 1, $2::timestamptz, $2::timestamptz)
  on conflict (subject) do update set
    failures = case when app.login_throttle.last_failure_at <= $2::timestamptz - make_interval(secs => $3)
      then 1 else app.login_throttle.failures + 1 end,
    last_failure_at = $2::timestamptz
  returning failures`;

const READ = 'select subject, failures, window_start, locked_until from app.login_throttle where subject = any($1::text[])';

const BUMP_RATE = `insert into app.rate_limits (key, window_start, count) values ($1, $2::timestamptz, 1)
  on conflict (key, window_start) do update set count = app.rate_limits.count + 1
  returning count`;

/**
 * The lock after the n-th failure in a row, in ms (0 while failures are free).
 * @param {number} n @param {typeof SIGN_IN_LIMITS} [limits] @returns {number}
 */
export function accountDelayMs(n, limits = SIGN_IN_LIMITS) {
  if (n <= limits.accountFreeFailures) return 0;
  const doublings = Math.min(n - limits.accountFreeFailures - 1, MAX_DOUBLINGS);
  return Math.min(limits.accountBaseDelayMs * 2 ** doublings, limits.accountMaxDelayMs);
}

/** @param {number} t @returns {(blocks: { reason: string, untilMs: number }[]) => SignInVerdict} */
const strictestAt = (t) => (blocks) => {
  const live = blocks.filter((b) => b.untilMs > t);
  if (live.length === 0) return { allowed: true };
  const worst = live.reduce((a, b) => (b.untilMs > a.untilMs ? b : a));
  return /** @type {SignInVerdict} */ ({ allowed: false, retryAfter: retryAfterSeconds(worst.untilMs - t), reason: worst.reason });
};

/**
 * @param {{ db: import('../db/tx.js').SystemDb, now?: () => number, limits?: typeof SIGN_IN_LIMITS }} options
 *   db: systemFor('src/identity/throttle.js'), from the composition root
 */
export function createThrottle({ db, now = Date.now, limits = SIGN_IN_LIMITS }) {
  if (!db || typeof db.system !== 'function') throw new TypeError('the throttle needs a db with system()');

  /**
   * Call before checking a password (and, with the user id, before a 2FA code). It counts the attempt
   * against the email, and answers whether the email, the address or the account is held back.
   * @param {{ ip?: string, email?: string, userId?: string|null }} who
   * @returns {Promise<SignInVerdict>} not allowed: answer 429 RATE_LIMITED with Retry-After: retryAfter
   */
  const checkSignIn = async ({ ip, email, userId } = {}) => {
    const acct = accountSubject(userId, email);
    if (!acct && ip === undefined) throw new TypeError('checkSignIn needs an email, a user id or an address');
    const ipKey = ipSubject(ip);
    const t = now();
    return db.system('throttle', async (q) => {
      const blocks = [];
      if (email) {
        const { rows: [row] } = await q.query(BUMP_WINDOW, [emailSubject(email), iso(t), limits.emailWindowMs / 1000]);
        if (row.failures > limits.emailAttempts) blocks.push({ reason: 'email', untilMs: msOf(row.window_start) + limits.emailWindowMs });
      }
      const { rows } = await q.query(READ, [[ipKey, acct].filter(Boolean)]);
      for (const row of rows) {
        const ipLive = msOf(row.window_start) + limits.ipWindowMs;
        if (row.subject === ipKey && row.failures >= limits.ipFailures) blocks.push({ reason: 'ip', untilMs: ipLive });
        else if (row.subject === acct && row.locked_until) blocks.push({ reason: 'account', untilMs: msOf(row.locked_until) });
      }
      return strictestAt(t)(blocks);
    });
  };

  /**
   * Call after a wrong password or 2FA code.
   * @param {{ ip?: string, email?: string, userId?: string|null }} who
   * @returns {Promise<{ accountFailures: number, lockedUntil: number|null, notifyOwner: boolean }>}
   *   notifyOwner: true once, at the 10th failure in a row of a real account: email its owner
   */
  const recordFailure = async ({ ip, email, userId } = {}) => {
    const acct = accountSubject(userId, email);
    const t = now();
    return db.system('throttle', async (q) => {
      await q.query(BUMP_WINDOW, [ipSubject(ip), iso(t), limits.ipWindowMs / 1000]);
      if (!acct) return { accountFailures: 0, lockedUntil: null, notifyOwner: false };
      const { rows: [{ failures }] } = await q.query(BUMP_ACCOUNT, [acct, iso(t), limits.accountResetMs / 1000]);
      const delay = accountDelayMs(failures, limits);
      const lockedUntil = delay > 0 ? t + delay : null;
      await q.query('update app.login_throttle set locked_until = $2::timestamptz where subject = $1',
        [acct, lockedUntil === null ? null : iso(lockedUntil)]);
      return { accountFailures: failures, lockedUntil, notifyOwner: Boolean(userId) && failures === limits.notifyOwnerAt };
    });
  };

  /** Call after a complete sign-in: the account's failures start over. @param {{ userId: string }} who */
  const recordSuccess = async ({ userId }) => {
    if (!userId) throw new TypeError('recordSuccess needs a user id');
    await db.system('throttle', (q) => q.query('delete from app.login_throttle where subject = $1', [accountSubject(userId)]));
  };

  /**
   * Counts one request against each rule, in one transaction; answers with the strictest refusal.
   * @param {RateRule[]} rules @returns {Promise<RateVerdict>}
   */
  const hitAll = async (rules) => {
    if (!Array.isArray(rules) || rules.length === 0) throw new TypeError('hitAll needs at least one rule');
    rules.forEach(checkRule);
    const t = now();
    const counted = await db.system('throttle', async (q) => {
      const out = [];
      for (const rule of rules) {
        const start = Math.floor(t / rule.windowMs) * rule.windowMs;
        const { rows: [{ count }] } = await q.query(BUMP_RATE, [rule.key, iso(start)]);
        out.push({ allowed: count <= rule.limit, count, retryAfter: retryAfterSeconds(start + rule.windowMs - t) });
      }
      return out;
    });
    const refused = counted.filter((v) => !v.allowed);
    if (refused.length === 0) return { allowed: true, count: Math.max(...counted.map((v) => v.count)), retryAfter: 0 };
    return refused.reduce((a, b) => (b.retryAfter > a.retryAfter ? b : a));
  };

  /**
   * The fixed-window helper: counts one request for rule.key in the current window.
   * @param {RateRule} rule @returns {Promise<RateVerdict>} not allowed: answer 429 RATE_LIMITED with Retry-After
   */
  const hit = async (rule) => {
    checkRule(rule);
    return hitAll([rule]);
  };

  /** The daily job: drops finished windows and idle counters; live locks stay. */
  const prune = async () => {
    const t = now();
    return db.system('throttle', async (q) => {
      const rate = await q.query('delete from app.rate_limits where window_start < $1::timestamptz', [iso(t - RATE_LIMIT_KEEP_MS)]);
      const thr = await q.query(`delete from app.login_throttle
        where (locked_until is null or locked_until < $1::timestamptz)
          and coalesce(last_failure_at, window_start) < $2::timestamptz
          and window_start < $2::timestamptz`, [iso(t), iso(t - limits.accountResetMs)]);
      return { rateLimits: rate.rowCount, throttle: thr.rowCount };
    });
  };

  return Object.freeze({ checkSignIn, recordFailure, recordSuccess, hit, hitAll, prune });
}
