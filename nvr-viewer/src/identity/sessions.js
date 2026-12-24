// Sessions (user-management spec §10.6, §3.7). The cookie holds 32 random bytes; the database keeps only
// sha256(token), and every lookup is by that hash (the hash is the key, so no constant-time compare is
// needed). Every read and write goes through db.system('auth'): nvr_app cannot see token hashes.
//
// A session is live while: not revoked; before its idle expiry (30 days, 7 for platform
// staff, or the shortest `security.sessionIdleHours` of the user's orgs; pushed forward at most once a
// minute) and its absolute expiry (90 days, 30 for platform staff); its security_version equals the user's (a password or
// 2FA change, or "sign out everywhere", bumps the user's and ends every other session); and the user is
// active.
//
// The token (the session's identity in the browser) rotates at sign-in, at 2FA completion and when
// entering or leaving support mode (V3.2.1): rotate() gives a new token for the same row.
import { createHash, randomBytes } from 'node:crypto';
import { isIP } from 'node:net';
import { isWellFormedToken } from './cookies.js';

export const IDLE_MS = 30 * 86400e3;
export const ABSOLUTE_MS = 90 * 86400e3;
export const STAFF_IDLE_MS = 7 * 86400e3;
export const STAFF_ABSOLUTE_MS = 30 * 86400e3;
/** last_seen_at and the idle expiry are written at most this often. */
export const TOUCH_EVERY_MS = 60e3;
const MAX_IDLE_HOURS = 24 * 30;
const MAX_USER_AGENT = 300;
const KINDS = new Set(['user', 'setup']);
const AMR = new Set(['pwd', 'otp', 'webauthn', 'oidc', 'link', 'recovery']);

/** @returns {string} a new cookie token (32 random bytes, base64url) */
export const newToken = () => randomBytes(32).toString('base64url');

/** @param {string} token @returns {Buffer} what the database stores */
export const hashToken = (token) => createHash('sha256').update(token, 'utf8').digest();

/**
 * @typedef {Readonly<{ id: string, kind: 'user'|'setup', userId: string, amr: readonly string[],
 *   authAt: number, securityVersion: number, activeOrgId: string|null, supportSessionId: string|null,
 *   isPlatformStaff: boolean, createdAt: number, lastSeenAt: number, idleExpiresAt: number,
 *   absoluteExpiresAt: number }>} Session
 * @typedef {import('../db/tx.js').Queryable} Queryable
 */

const COLUMNS = `s.id, s.kind, s.user_id, s.amr, s.auth_at, s.security_version::text as security_version,
  s.active_org_id, s.support_session_id, s.created_at, s.last_seen_at, s.idle_expires_at, s.absolute_expires_at,
  s.revoked_at, u.security_version::text as user_security_version, u.status as user_status, u.is_platform_staff`;

/** @param {unknown} v @returns {number} */
const ms = (v) => (v instanceof Date ? v.getTime() : v === null || v === undefined ? NaN : new Date(String(v)).getTime());

/** @returns {Session} */
function toSession(r) {
  return Object.freeze({
    id: r.id, kind: r.kind, userId: r.user_id, amr: Object.freeze([...(r.amr ?? [])]), authAt: ms(r.auth_at),
    securityVersion: Number(r.security_version), activeOrgId: r.active_org_id ?? null,
    supportSessionId: r.support_session_id ?? null, isPlatformStaff: r.is_platform_staff === true,
    createdAt: ms(r.created_at), lastSeenAt: ms(r.last_seen_at), idleExpiresAt: ms(r.idle_expires_at),
    absoluteExpiresAt: ms(r.absolute_expires_at),
  });
}

/** Is a row (with the user's columns) a live session at `now`? */
function isLive(r, now) {
  return !r.revoked_at && r.user_status === 'active' && r.security_version === r.user_security_version
    && ms(r.idle_expires_at) > now && ms(r.absolute_expires_at) > now;
}

/** @param {unknown} amr */
function checkAmr(amr) {
  if (!Array.isArray(amr) || amr.length === 0 || !amr.every((m) => AMR.has(m))) {
    throw new TypeError('amr must list how the user signed in (pwd, otp, webauthn, …)');
  }
}

const cleanIp = (ip) => (typeof ip === 'string' && isIP(ip) ? ip : null);
const cleanAgent = (ua) => (typeof ua === 'string' && ua ? ua.slice(0, MAX_USER_AGENT) : null);

/**
 * The idle window for a user: the default, or the shortest `security.sessionIdleHours` (1–720) among the
 * orgs where they are an active member.
 * @param {Queryable} q @param {string} userId @param {number} defaultMs
 */
async function idleMsFor(q, userId, defaultMs) {
  const { rows } = await q.query(`select min((o.security->>'sessionIdleHours')::numeric) as hours
    from app.memberships m join app.orgs o on o.id = m.org_id
    where m.user_id = $1 and m.status = 'active' and jsonb_typeof(o.security->'sessionIdleHours') = 'number'`, [userId]);
  const hours = Number(rows[0]?.hours);
  return Number.isFinite(hours) && hours >= 1 && hours <= MAX_IDLE_HOURS ? Math.min(defaultMs, hours * 3600e3) : defaultMs;
}

/**
 * The org a new session starts in: the user's first active customer org (today's data lives in one, spec
 * §16.3), else their first org of any kind, else none. PUT /api/me/active-org changes it.
 * @param {Queryable} q @param {string} userId @returns {Promise<string|null>}
 */
async function defaultOrg(q, userId) {
  const { rows } = await q.query(`select o.id from app.memberships m join app.orgs o on o.id = m.org_id
    where m.user_id = $1 and m.status = 'active' and o.status = 'active'
    order by (o.kind = 'platform'), o.name, o.id limit 1`, [userId]);
  return rows[0]?.id ?? null;
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, now?: () => number, idleMs?: number, absoluteMs?: number,
 *   staffIdleMs?: number, staffAbsoluteMs?: number }} deps  sys: the capability of 'src/identity/sessions.js'
 */
export function createSessions({
  sys, now = Date.now, idleMs = IDLE_MS, absoluteMs = ABSOLUTE_MS, staffIdleMs = STAFF_IDLE_MS, staffAbsoluteMs = STAFF_ABSOLUTE_MS,
}) {
  if (!sys || typeof sys.system !== 'function') throw new TypeError('sessions need the system capability');
  /** @template T @param {(q: Queryable) => Promise<T>} fn @returns {Promise<T>} */
  const auth = (fn) => sys.system('auth', fn);
  const usualIdle = (isStaff) => (isStaff ? Math.min(idleMs, staffIdleMs) : idleMs);

  const readById = async (q, id) => toSession((await q.query(`select ${COLUMNS} from app.sessions s
    join app.users u on u.id = s.user_id where s.id = $1`, [id])).rows[0]);

  async function createIn(q, { userId, amr, kind = 'user', ip, userAgent, activeOrgId }) {
    if (!KINDS.has(kind)) throw new TypeError('session kind must be user or setup');
    checkAmr(amr);
    const at = now();
    const user = (await q.query(`select security_version::text as sv, is_platform_staff from app.users
      where id = $1 and status = 'active'`, [userId])).rows[0];
    if (!user) throw new TypeError('no active user to make a session for');
    if (activeOrgId === undefined) activeOrgId = await defaultOrg(q, userId);
    const idle = at + await idleMsFor(q, userId, usualIdle(user.is_platform_staff));
    const absolute = at + (user.is_platform_staff ? Math.min(absoluteMs, staffAbsoluteMs) : absoluteMs);
    const token = newToken();
    const { rows } = await q.query(`insert into app.sessions (token_hash, kind, user_id, active_org_id, amr, auth_at,
        security_version, created_at, last_seen_at, idle_expires_at, absolute_expires_at, ip, user_agent)
      values ($1, $2, $3, $4, $5, $6, $7, $6, $6, $8, $9, $10, $11) returning id`,
    [hashToken(token), kind, userId, activeOrgId, amr, new Date(at), user.sv, new Date(Math.min(idle, absolute)),
      new Date(absolute), cleanIp(ip), cleanAgent(userAgent)]);
    return { token, session: await readById(q, rows[0].id) };
  }

  /**
   * Creates a session, in the caller's nvr_system transaction when `q` is given, else in its own.
   * @param {{ userId: string, amr: string[], kind?: 'user'|'setup', ip?: string, userAgent?: string,
   *   activeOrgId?: string|null }} input
   * @param {Queryable} [q]
   * @returns {Promise<{ token: string, session: Session }>}
   */
  const create = (input, q) => (q ? createIn(q, input) : auth((tq) => createIn(tq, input)));

  /**
   * The live session of a cookie token, or null. Pushes the idle expiry forward (at most once a minute).
   * @param {string|null} token
   * @returns {Promise<Session|null>}
   */
  const lookup = (token) => {
    if (!isWellFormedToken(token)) return Promise.resolve(null);
    return auth(async (q) => {
      const row = (await q.query(`select ${COLUMNS} from app.sessions s join app.users u on u.id = s.user_id
        where s.token_hash = $1 and s.kind in ('user', 'setup')`, [hashToken(token)])).rows[0];
      const at = now();
      if (!row || !isLive(row, at)) return null;
      if (at - ms(row.last_seen_at) < TOUCH_EVERY_MS) return toSession(row);
      const idle = Math.min(at + await idleMsFor(q, row.user_id, usualIdle(row.is_platform_staff)), ms(row.absolute_expires_at));
      await q.query('update app.sessions set last_seen_at = $2, idle_expires_at = $3 where id = $1',
        [row.id, new Date(at), new Date(idle)]);
      return toSession({ ...row, last_seen_at: new Date(at), idle_expires_at: new Date(idle) });
    });
  };

  /**
   * A new token for a live session (fixation defence). The old token stops working at once.
   * @param {string} sessionId
   * @param {{ amr?: string[], authAt?: boolean, kind?: 'user' }} [change]
   *   amr: replace how they signed in; authAt: set to now; kind: promote a setup session to a full one
   * @returns {Promise<{ token: string, session: Session }|null>} null when the session is not live
   */
  const rotate = (sessionId, change = {}) => auth(async (q) => {
    if (change.amr) checkAmr(change.amr);
    if (change.kind !== undefined && change.kind !== 'user') throw new TypeError('a session can only become a user session');
    const at = now();
    const token = newToken();
    const { rowCount } = await q.query(`update app.sessions set token_hash = $2,
        amr = coalesce($3, amr), auth_at = coalesce($4, auth_at), kind = coalesce($6, kind)
      where id = $1 and revoked_at is null and absolute_expires_at > $5 and idle_expires_at > $5`,
    [sessionId, hashToken(token), change.amr ?? null, change.authAt ? new Date(at) : null, new Date(at), change.kind ?? null]);
    return rowCount ? { token, session: await readById(q, sessionId) } : null;
  });

  /**
   * Records a step-up: auth_at = now, and amr = the methods of this step-up (so a passkey-only check sees
   * how the latest sign-in was made, not an older one).
   * @param {string} sessionId @param {string[]} amr
   * @returns {Promise<number|null>} the new auth time, or null when the session is not live
   */
  const markStepUp = (sessionId, amr) => auth(async (q) => {
    checkAmr(amr);
    const at = now();
    const { rowCount } = await q.query(`update app.sessions set auth_at = $2, amr = $3
      where id = $1 and revoked_at is null and absolute_expires_at > $2 and idle_expires_at > $2`,
    [sessionId, new Date(at), amr]);
    return rowCount ? at : null;
  });

  // An org the user is not a member of, where something is shared with them now ("Shared with me", §12.9):
  // a live grant to them, or to an org they are an active member of (as app.shared_with_me() lists them).
  // Acting there, can() gives them that grant's rights only. $2: the user, $3: the org, $4: now.
  const SHARES_WITH_USER = `exists (select 1 from app.grants g join app.orgs o on o.id = g.org_id
      where g.org_id = $3 and o.status = 'active' and g.revoked_at is null
        and (g.valid_from is null or g.valid_from <= $4) and (g.valid_until is null or g.valid_until > $4)
        and ((g.subject_user_id = $2 and not exists (select 1 from app.memberships sm
               where sm.org_id = $3 and sm.user_id = $2 and sm.status <> 'active'))
          or g.subject_org_id in (select m.org_id from app.memberships m join app.orgs so on so.id = m.org_id
                                  where m.user_id = $2 and m.status = 'active' and so.status = 'active')))`;

  /**
   * Switches a live session's active org, only to an active org where the user is an active member.
   * Also an org that shares something with them now (SHARES_WITH_USER): they act there with the grant's rights.
   * @param {string} sessionId @param {string} userId @param {string} orgId
   * @returns {Promise<boolean>} false when the org is not one of theirs or the session is not live
   */
  const setActiveOrg = (sessionId, userId, orgId) => auth(async (q) => {
    const { rowCount } = await q.query(`update app.sessions s set active_org_id = $3
      where s.id = $1 and s.user_id = $2 and s.revoked_at is null and s.idle_expires_at > $4 and s.absolute_expires_at > $4
        and (exists (select 1 from app.memberships m join app.orgs o on o.id = m.org_id
                     where m.user_id = $2 and m.org_id = $3 and m.status = 'active' and o.status = 'active')
          or ${SHARES_WITH_USER})`,
    [sessionId, userId, orgId, new Date(now())]);
    return rowCount > 0;
  });

  /**
   * Revokes one session; with userId, only if it is that user's (the device list).
   * @param {string} sessionId @param {{ reason?: string, userId?: string }} [opts]
   * @returns {Promise<boolean>} whether a live session was revoked
   */
  const revoke = (sessionId, { reason = 'signed_out', userId } = {}) => auth(async (q) => {
    const { rowCount } = await q.query(`update app.sessions set revoked_at = $2, revoked_reason = $3
      where id = $1 and revoked_at is null and ($4::uuid is null or user_id = $4)`,
    [sessionId, new Date(now()), reason, userId ?? null]);
    return rowCount > 0;
  });

  async function endOthersIn(q, userId, { keepSessionId = null, reason = 'signed_out_everywhere' }) {
    const { rows } = await q.query(`update app.users set security_version = security_version + 1 where id = $1
      returning security_version::text as sv`, [userId]);
    if (!rows[0]) throw new TypeError('no such user');
    await q.query(`update app.sessions set revoked_at = $3, revoked_reason = $4
      where user_id = $1 and revoked_at is null and ($2::uuid is null or id <> $2)`,
    [userId, keepSessionId, new Date(now()), reason]);
    // A pending address change (or verification) asked for before this point dies with the old sessions:
    // someone who briefly held the account must not move it to their own address after the owner reset the
    // password, changed it or 2FA, or signed out everywhere (security review, finding 5).
    await q.query(`update app.email_tokens set used_at = $2 where user_id = $1
      and purpose in ('change_email', 'verify_email') and used_at is null`, [userId, new Date(now())]);
    if (keepSessionId) {
      await q.query('update app.sessions set security_version = $2 where id = $1 and user_id = $3', [keepSessionId, rows[0].sv, userId]);
    }
    return Number(rows[0].sv);
  }

  /**
   * Ends every session of a user but `keepSessionId`: bumps users.security_version, revokes the others, and
   * moves the kept one to the new version. Pass `q` to run inside the transaction of the change that causes
   * it (a password or 2FA change).
   * @param {string} userId @param {{ keepSessionId?: string|null, reason?: string }} [opts]
   * @param {Queryable} [q]
   * @returns {Promise<number>} the user's new security version
   */
  const endOthers = (userId, opts = {}, q) => (q ? endOthersIn(q, userId, opts) : auth((tq) => endOthersIn(tq, userId, opts)));

  /**
   * The user's live sessions, most recently used first (the device list; never the token hash).
   * @param {string} userId
   * @returns {Promise<readonly Readonly<{ id: string, createdAt: number, lastSeenAt: number, ip: string|null, userAgent: string|null }>[]>}
   */
  const listForUser = (userId) => auth(async (q) => {
    const at = new Date(now());
    const { rows } = await q.query(`select s.id, s.created_at, s.last_seen_at, host(s.ip) as ip, s.user_agent
      from app.sessions s join app.users u on u.id = s.user_id
      where s.user_id = $1 and s.kind = 'user' and s.revoked_at is null and s.idle_expires_at > $2
        and s.absolute_expires_at > $2 and s.security_version = u.security_version
      order by s.last_seen_at desc, s.id desc limit 200`, [userId, at]);
    return Object.freeze(rows.map((r) => Object.freeze({
      id: r.id, createdAt: ms(r.created_at), lastSeenAt: ms(r.last_seen_at), ip: r.ip ?? null, userAgent: r.user_agent ?? null,
    })));
  });

  /**
   * Puts a session whose org is gone (a support session ended, they were removed from it) back in an org of
   * the person's own, as a new sign-in would. @returns {Promise<string|null>} the org, or null when they have none
   */
  async function returnHome(sessionId, userId) {
    const orgId = await auth((q) => defaultOrg(q, userId));
    return orgId && await setActiveOrg(sessionId, userId, orgId) ? orgId : null;
  }

  return Object.freeze({ create, lookup, rotate, markStepUp, setActiveOrg, returnHome, revoke, endOthers, listForUser });
}
