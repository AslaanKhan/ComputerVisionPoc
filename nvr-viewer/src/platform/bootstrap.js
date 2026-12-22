// T2.10: first run (spec §11.1). Two steps:
//
// 1. prepare() (scripts/bootstrap.js, the operator's terminal): one-time, under an advisory lock, refused
//    once any platform staff exists. Makes sure the platform org exists (requiring 2FA) with its data key
//    (TOTP secrets and the email outbox are encrypted with it), creates the user
//    (pending) and a `setup` token valid for 30 minutes, and returns the link <NVR_APP_PUBLIC_URL>/#/setup?
//    token=… for the operator's terminal only: it is not logged and not emailed (email may not exist yet).
// 2. complete() (the service behind /api/setup/:token): checks the one-time rule again, spends the token,
//    sets the password, and makes the user active, Owner of the platform org and Super Admin (scope all).
//    Because the platform org requires 2FA, the session it gives is a `setup` session that may only enrol
//    TOTP (mfa.js promotes it once TOTP is confirmed): TOTP is forced before anything else. A passkey comes
//    once the domain exists. When migrate:json already made MoreYeahs (rollout S2 before S3) and it has no
//    active Owner, the first Super Admin becomes its Owner too.
// A link that expired before setup was done: run prepare() again. Each run replaces every live setup
// token (one link at a time, whichever email it was for) until a Super Admin exists; then it refuses.

import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { checkPublicUrl, tokenLink } from '../identity/email/links.js';
import { checkPasswordPolicy } from '../identity/password-policy.js';
import { WEAK_TEXT, weakPasswordDetails } from '../web/auth-route-kit.js';
import { hashPassword } from '../identity/passwords.js';
import { parseInput } from '../tenancy/errors.js';
import { ownerIfNone, TARGET_ORG } from '../migrate-json/org.js';
import { NO_AUDIT, refuse } from './common.js';
import { DISPLAY_NAME_MAX } from '../identity/names.js';

export const SETUP_MS = 30 * 60e3;
/** pg_advisory_xact_lock id for the one-time rule (the migrations use 4242). */
export const BOOTSTRAP_LOCK_ID = 4243;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const prepareSchema = z.strictObject({ email: z.email().max(254), name: z.string().trim().min(1).max(DISPLAY_NAME_MAX) });
const completeSchema = z.strictObject({ token: z.string(), password: z.string().max(1024),
  displayName: z.string().trim().min(1).max(DISPLAY_NAME_MAX).optional(),
  ip: z.string().max(64).optional(), userAgent: z.string().max(300).optional() });

const sha256 = (token) => createHash('sha256').update(token, 'utf8').digest();
const iso = (ms) => new Date(ms).toISOString();
const invalidToken = () => refuse('TOKEN_INVALID', 400, undefined, 'This setup link is not valid any more. Run the bootstrap script again.');

/** Under the lock: refuses once anyone is platform staff (revoked ones count too). */
async function oneTime(q) {
  await q.query('select pg_advisory_xact_lock($1)', [BOOTSTRAP_LOCK_ID]);
  const { rows } = await q.query('select 1 from app.platform_staff limit 1');
  if (rows.length) throw refuse('ALREADY_BOOTSTRAPPED', 409, undefined, 'The platform already has its first Super Admin.');
}

/**
 * The platform org (made if missing), requiring 2FA, with its data key: TOTP secrets and the email outbox
 * are encrypted with it, so the first Super Admin could not enrol TOTP without one.
 */
async function platformOrg(q, orgKeys) {
  const { rows: [found] } = await q.query(`update app.orgs set security = security || '{"require2fa": true}'::jsonb
    where kind = 'platform' returning id`);
  const orgId = found?.id ?? (await q.query(`insert into app.orgs (slug, name, kind, plan_key, security)
    values ('platform', 'Platform', 'platform', 'internal', '{"require2fa": true}') returning id`)).rows[0].id;
  if (orgKeys) {
    const { rows: keyed } = await q.query('select 1 from app.org_keys where org_id = $1 limit 1', [orgId]);
    if (!keyed.length) await orgKeys.createForOrg(q, orgId);
  }
  return orgId;
}

/** A new pending user, or the pending one a previous run made; anyone else with the email is refused. */
async function pendingUser(q, email, name) {
  const { rows: [u] } = await q.query('select id, status from app.users where email = $1', [email]);
  if (u && u.status !== 'pending') throw refuse('EMAIL_TAKEN', 409, undefined, 'An account with this email already exists.');
  if (u) {
    await q.query('update app.users set display_name = $2 where id = $1', [u.id, name]);
    return u.id;
  }
  return (await q.query(`insert into app.users (email, display_name, status) values ($1, $2, 'pending') returning id`,
    [email, name])).rows[0].id;
}

/**
 * @param {{ sys: import('../db/tx.js').SystemDb, publicUrl: string,
 *   orgKeys?: { createForOrg: (q: import('../db/tx.js').Queryable, orgId: string) => Promise<unknown> },
 *   hasher?: { hash: (password: string) => Promise<string> },
 *   sessions?: { create: (input: object, q: import('../db/tx.js').Queryable) => Promise<{ token: string }> },
 *   audit?: import('./common.js').Audit, now?: () => number }} deps
 *   sys: the capability of 'src/platform/bootstrap.js'; sessions: src/identity/sessions.js (for the setup session);
 *   orgKeys: required by prepare() (the script), which makes the platform org's data key; the setup route
 *   (complete() only) runs where prepare() has already made it
 */
export function createBootstrap({ sys, publicUrl, orgKeys, hasher = { hash: hashPassword }, sessions, audit = NO_AUDIT, now = Date.now }) {
  if (sys === null || typeof sys !== 'object') throw new TypeError('bootstrap needs a system capability');
  const base = checkPublicUrl(publicUrl);
  const run = (fn) => sys.system('bootstrap', fn);

  /** The live setup token's user, without spending it. */
  const peekIn = async (q, token, at) => (await q.query(`select t.id, t.user_id, u.email::text as email, u.display_name
    from app.email_tokens t join app.users u on u.id = t.user_id where t.token_hash = $1 and t.purpose = 'setup'
      and t.used_at is null and t.expires_at > $2::timestamptz and u.status = 'pending'`, [sha256(token), iso(at)])).rows[0];

  return Object.freeze({
    /** Step 1, for the operator's terminal. @returns {Promise<{ link: string, expiresAt: string, userId: string }>} */
    async prepare(input) {
      if (typeof orgKeys?.createForOrg !== 'function') throw new TypeError('bootstrap needs the org keys to make the platform org\'s data key');
      const body = parseInput(prepareSchema, input);
      const token = randomBytes(32).toString('base64url');
      const at = now();
      const userId = await run(async (q) => {
        await oneTime(q);
        await platformOrg(q, orgKeys);
        const id = await pendingUser(q, body.email, body.name);
        await q.query(`update app.email_tokens set used_at = $1::timestamptz where purpose = 'setup' and used_at is null`,
          [iso(at)]);
        await q.query(`insert into app.email_tokens (user_id, purpose, token_hash, expires_at)
          values ($1, 'setup', $2, $3::timestamptz)`, [id, sha256(token), iso(at + SETUP_MS)]);
        return id;
      });
      return Object.freeze({ link: tokenLink(base, 'setup', token), expiresAt: iso(at + SETUP_MS), userId });
    },

    /** Who a setup link is for (the setup page shows it), or null. */
    async peek(token) {
      if (typeof token !== 'string' || !TOKEN.test(token)) return null;
      const r = await run((q) => peekIn(q, token, now()));
      return r ? Object.freeze({ email: r.email, name: r.display_name }) : null;
    },

    /** Step 2: password, then the first Super Admin; returns a setup session that may only enrol TOTP. */
    async complete(input) {
      const body = parseInput(completeSchema, input);
      if (!TOKEN.test(body.token)) throw invalidToken();
      const found = await run((q) => peekIn(q, body.token, now()));
      if (!found) throw invalidToken();
      const policy = checkPasswordPolicy(body.password, { email: found.email });
      if (!policy.ok) {
        throw refuse('VALIDATION', 400, weakPasswordDetails(policy.problems, 'password'),
          WEAK_TEXT[policy.problems[0]] ?? 'Choose a stronger password.');
      }
      const phc = await hasher.hash(body.password);
      return run(async (q) => {
        await oneTime(q);
        const at = now();
        const spent = await q.query(`update app.email_tokens set used_at = $2::timestamptz where id = $1 and used_at is null
          and expires_at > $2::timestamptz`, [found.id, iso(at)]);
        if (spent.rowCount !== 1) throw invalidToken();
        const userId = found.user_id;
        if (body.displayName) await q.query('update app.users set display_name = $2 where id = $1', [userId, body.displayName]);
        const orgId = await platformOrg(q, orgKeys);
        await makeSuperAdmin(q, { userId, orgId, phc, at });
        const moreyeahs = (await q.query('select id from app.orgs where slug = $1', [TARGET_ORG.slug])).rows[0];
        if (moreyeahs) await ownerIfNone(q, moreyeahs.id, userId);
        await audit.write({ orgId, action: 'platform.bootstrap', outcome: 'success', actorKind: 'user', actorUserId: userId,
          platformVisible: true, resourceType: 'user', resourceId: userId, details: { email: found.email } }, q);
        const session = sessions ? await sessions.create({ userId, amr: ['pwd'], kind: 'setup', ip: body.ip,
          userAgent: body.userAgent, activeOrgId: orgId }, q) : null;
        return Object.freeze({ userId, orgId, next: 'mfa_setup', token: session?.token ?? null });
      });
    },
  });
}

/** Password, active, Owner of the platform org, Super Admin over every org. */
async function makeSuperAdmin(q, { userId, orgId, phc, at }) {
  await q.query(`insert into app.password_credentials (user_id, phc, changed_at, must_change) values ($1, $2, $3::timestamptz, false)
    on conflict (user_id) do update set phc = excluded.phc, changed_at = excluded.changed_at, must_change = false`,
  [userId, phc, iso(at)]);
  await q.query(`update app.users set status = 'active', email_verified_at = $2::timestamptz, is_platform_staff = true
    where id = $1`, [userId, iso(at)]);
  await q.query(`insert into app.memberships (org_id, user_id, role_id)
    select $1, $2, id from app.roles where org_id is null and key = 'owner'`, [orgId, userId]);
  await q.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by, note)
    select $1, id, 'all', $1, 'bootstrap' from app.roles where org_id is null and scope = 'platform' and key = 'super_admin'`,
  [userId]);
  await q.query('update app.platform_state set version = version + 1');
}
