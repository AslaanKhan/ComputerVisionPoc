// T5.1: platform staff (spec §7.2, §8.3, §11.5, §11.6): who is staff, with which built-in platform role, over
// which orgs (every org, or a list, each optionally with that integrator's customer orgs).
//
// Reading needs platform.staff.manage held; every change also needs its passkey step-up (can() decides,
// TOTP behind the flag). Nobody changes their own staff record. A Super Admin covers every org.
//
// "At least 2 Super Admins, each with a passkey" (§11.6): health() reports it for the console. Demoting or
// removing a Super Admin that would leave fewer than two is refused. Passkeys are off unless
// the server is told its name for them (NVR_APP_WEBAUTHN_RP_ID): while deps.passkeysAvailable is false,
// TOTP is checked in their place; once it is true, making someone a Super Admin needs their passkey.

import { z } from 'zod';
import { getPlatformRole } from '../policy/roles.js';
import { parseInput } from '../tenancy/errors.js';
import { uuid } from '../tenancy/validate.js';
import { bumpScopes, checkPlatformDeps, platformAudit, refuse, requireHolds, requirePlatform } from './common.js';

const PERM = 'platform.staff.manage';
const SUPER = 'super_admin';
/** Super Admins the platform keeps at the least (break-glass and staff changes need a second one). */
export const MIN_SUPER_ADMINS = 2;

const roleKey = z.string().refine((k) => Boolean(getPlatformRole(k)), { message: 'Unknown platform role.' });
const scopeOrgs = z.array(z.strictObject({ orgId: uuid, includeChildren: z.boolean().default(true) }))
  .max(500).optional();
const scopeRule = (v, ctx) => {
  if (v.orgScope === 'list' && !(v.orgs?.length > 0)) ctx.addIssue({ code: 'custom', path: ['orgs'], message: 'List at least one org.' });
  if (v.orgScope === 'all' && v.orgs?.length) ctx.addIssue({ code: 'custom', path: ['orgs'], message: 'Every org: no list.' });
  if (v.roleKey === SUPER && v.orgScope === 'list') ctx.addIssue({ code: 'custom', path: ['orgScope'], message: 'A Super Admin covers every org.' });
};
const grantSchema = z.strictObject({ email: z.email().max(254), roleKey, orgScope: z.enum(['all', 'list']),
  orgs: scopeOrgs, note: z.string().trim().max(300).optional() }).superRefine(scopeRule);
const updateSchema = z.strictObject({ roleKey: roleKey.optional(), orgScope: z.enum(['all', 'list']).optional(),
  orgs: scopeOrgs, note: z.string().trim().max(300).optional() });
// 3–500, as spec §12.4 and the staff page have it.
const revokeSchema = z.strictObject({ reason: z.string().trim().min(3).max(500) });

const STAFF_SQL = `select ps.user_id, u.email::text as email, u.display_name, r.key as role_key, r.name as role_name,
    ps.org_scope, ps.granted_by, ps.granted_at, ps.note,
    exists (select 1 from app.webauthn_credentials w where w.user_id = ps.user_id) as has_passkey,
    exists (select 1 from app.totp_credentials c where c.user_id = ps.user_id and c.confirmed_at is not null) as has_totp,
    coalesce((select json_agg(json_build_object('orgId', so.org_id, 'name', o.name, 'includeChildren', so.include_children)
      order by o.name) from app.platform_staff_orgs so join app.orgs o on o.id = so.org_id
      where so.user_id = ps.user_id), '[]') as orgs
  from app.platform_staff ps join app.users u on u.id = ps.user_id join app.roles r on r.id = ps.platform_role_id
  where ps.revoked_at is null`;

function toStaff(r) {
  return Object.freeze({ userId: r.user_id, email: r.email, displayName: r.display_name, roleKey: r.role_key,
    roleName: r.role_name, orgScope: r.org_scope, orgs: Object.freeze(r.orgs), grantedBy: r.granted_by,
    grantedAt: r.granted_at instanceof Date ? r.granted_at.toISOString() : r.granted_at, note: r.note ?? null,
    hasPasskey: r.has_passkey, hasTotp: r.has_totp });
}

const readStaff = async (q, userId) => {
  const { rows } = await q.query(`${STAFF_SQL} and ps.user_id = $1`, [userId]);
  return rows[0] ? toStaff(rows[0]) : null;
};

/** The console's check: at least two Super Admins, each with a passkey (TOTP while passkeys are off). */
function healthOf(staff, passkeysAvailable) {
  const supers = staff.filter((s) => s.roleKey === SUPER);
  const factor = passkeysAvailable ? 'hasPasskey' : 'hasTotp';
  const missing = supers.filter((s) => !s[factor]).map((s) => s.userId);
  const warnings = [];
  if (supers.length < MIN_SUPER_ADMINS) warnings.push({ code: 'TOO_FEW_SUPER_ADMINS', have: supers.length, need: MIN_SUPER_ADMINS });
  if (missing.length) warnings.push({ code: passkeysAvailable ? 'SUPER_ADMIN_WITHOUT_PASSKEY' : 'SUPER_ADMIN_WITHOUT_TOTP', userIds: missing });
  if (!passkeysAvailable) warnings.push({ code: 'PASSKEYS_UNAVAILABLE', withPasskey: supers.filter((s) => s.hasPasskey).length });
  return Object.freeze({ superAdmins: supers.length, ok: warnings.every((w) => w.code === 'PASSKEYS_UNAVAILABLE')
    && supers.length >= MIN_SUPER_ADMINS, passkeysAvailable, warnings: Object.freeze(warnings) });
}

/** Refuses a change that would leave fewer than MIN_SUPER_ADMINS (the rows are locked first). */
async function keepSuperAdmins(q, userId) {
  const { rows } = await q.query(`select ps.user_id from app.platform_staff ps join app.roles r on r.id = ps.platform_role_id
    where r.key = $1 and ps.revoked_at is null for update of ps`, [SUPER]);
  if (rows.some((r) => r.user_id === userId) && rows.length - 1 < MIN_SUPER_ADMINS) {
    throw refuse('LAST_SUPER_ADMINS', 409, { have: rows.length, need: MIN_SUPER_ADMINS },
      'Keep at least two Super Admins: add another before removing this one.');
  }
}

async function requireOrgs(q, orgs = []) {
  const ids = orgs.map((o) => o.orgId);
  const { rows } = await q.query('select id from app.orgs where id = any($1::uuid[])', [ids]);
  const found = new Set(rows.map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length) throw refuse('VALIDATION', 400, { issues: [{ path: 'orgs', message: 'Unknown org.' }] });
}

async function writeScope(q, userId, orgScope, orgs = []) {
  await q.query('delete from app.platform_staff_orgs where user_id = $1', [userId]);
  if (orgScope !== 'list') return;
  await q.query(`insert into app.platform_staff_orgs (user_id, org_id, include_children)
    select $1, o.org_id, o.include_children from json_to_recordset($2::json) as o(org_id uuid, include_children boolean)`,
  [userId, JSON.stringify(orgs.map((o) => ({ org_id: o.orgId, include_children: o.includeChildren })))]);
}

const roleId = async (q, key) => (await q.query(`select id from app.roles where org_id is null and scope = 'platform'
  and key = $1`, [key])).rows[0].id;

/** A user id in lower case, as it is compared below, or null (then NOT_FOUND, once the caller is known to be allowed). */
const idOf = (given) => uuid.safeParse(given).data ?? null;

function notSelf(actor, userId) {
  if (actor.principal.userId === userId) {
    throw refuse('PERMISSION_DENIED', 403, undefined, 'Another Super Admin must change your own staff record.');
  }
}

/**
 * @param {import('./common.js').PlatformDeps & { passkeysAvailable?: boolean }} deps
 *   passkeysAvailable: from config; false until the domain exists and WebAuthn can run.
 */
export function createStaffService(deps) {
  checkPlatformDeps(deps);
  const run = (fn) => deps.sys.system('platform-console', fn);
  const passkeysAvailable = deps.passkeysAvailable === true;

  /**
   * Staff always use a second factor (security review): TOTP or a passkey first. With passkeys live, a Super
   * Admin must have a passkey; until then that is only a warning.
   */
  const checkFactor = (target, key) => {
    if (!target.hasTotp && !target.hasPasskey) {
      throw refuse('SECOND_FACTOR_REQUIRED', 409, undefined,
        `This person must first turn on two-step sign-in (an authenticator app${passkeysAvailable ? ' or a passkey' : ''}) on their Account page. Then add them again.`);
    }
    if (key === SUPER && passkeysAvailable && !target.hasPasskey) {
      throw refuse('PASSKEY_REQUIRED', 409, undefined, 'A Super Admin needs a passkey first.');
    }
  };

  return Object.freeze({
    /** The built-in platform roles with their platform permissions. */
    roles(actor) {
      requireHolds(actor, PERM);
      return ['super_admin', 'platform_admin', 'support', 'billing', 'auditor'].map((k) => getPlatformRole(k))
        .filter(Boolean).map((r) => Object.freeze({ key: r.key, name: r.name, platformPerms: Object.freeze([...r.platformPerms].sort()) }));
    },

    /** Active staff and the Super Admin check. */
    async list(actor) {
      requireHolds(actor, PERM);
      return run(async (q) => {
        const staff = (await q.query(`${STAFF_SQL} order by u.display_name`)).rows.map(toStaff);
        return Object.freeze({ items: Object.freeze(staff), health: healthOf(staff, passkeysAvailable) });
      });
    },

    /** Makes an existing, active user staff (again, if they were before). */
    async grant(actor, input) {
      const body = parseInput(grantSchema, input);
      requirePlatform(actor, PERM);
      return run(async (q) => {
        const user = (await q.query(`select id, status from app.users where email = $1`, [body.email])).rows[0];
        if (!user || user.status !== 'active') throw refuse('NOT_FOUND', 404, undefined, 'No active user has that email.');
        notSelf(actor, user.id);
        if (await readStaff(q, user.id)) throw refuse('ALREADY_STAFF', 409, undefined, 'This person is already staff.');
        await requireOrgs(q, body.orgs);
        const factors = (await q.query(`select exists (select 1 from app.webauthn_credentials where user_id = $1) as has_passkey,
            exists (select 1 from app.totp_credentials where user_id = $1 and confirmed_at is not null) as has_totp`,
        [user.id])).rows[0];
        checkFactor({ hasPasskey: factors.has_passkey, hasTotp: factors.has_totp }, body.roleKey);
        await q.query(`insert into app.platform_staff (user_id, platform_role_id, org_scope, granted_by, note)
            values ($1, $2, $3, $4, $5)
          on conflict (user_id) do update set platform_role_id = excluded.platform_role_id, org_scope = excluded.org_scope,
            granted_by = excluded.granted_by, granted_at = now(), revoked_at = null, note = excluded.note`,
        [user.id, await roleId(q, body.roleKey), body.orgScope, actor.principal.userId, body.note ?? null]);
        await writeScope(q, user.id, body.orgScope, body.orgs);
        // Staff sessions are shorter than other people's: end the longer ones so the next sign-in gets the staff rules.
        await q.query(`update app.users set is_platform_staff = true, security_version = security_version + 1
          where id = $1`, [user.id]);
        await bumpScopes(q, [{ orgScope: body.orgScope, orgs: body.orgs }]);
        const staff = await readStaff(q, user.id);
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.staff.grant', resourceType: 'user',
          resourceId: user.id, details: { roleKey: body.roleKey, orgScope: body.orgScope, orgs: body.orgs?.length ?? 0 } });
        return staff;
      });
    },

    /** Role, scope and note. Demoting one of the last two Super Admins is refused. */
    async update(actor, givenUserId, input) {
      const userId = idOf(givenUserId);
      const body = parseInput(updateSchema, input);
      requirePlatform(actor, PERM);
      return run(async (q) => {
        const before = await requireStaff(q, actor, userId);
        const next = { roleKey: body.roleKey ?? before.roleKey, orgScope: body.orgScope ?? before.orgScope,
          orgs: body.orgs ?? (body.orgScope === 'all' ? undefined : before.orgs.map(({ orgId, includeChildren }) => ({ orgId, includeChildren }))) };
        parseInput(z.any().superRefine((v, ctx) => scopeRule(v, ctx)), next);
        if (before.roleKey === SUPER && next.roleKey !== SUPER) await keepSuperAdmins(q, userId);
        checkFactor(before, next.roleKey === before.roleKey ? null : next.roleKey);
        await requireOrgs(q, next.orgs);
        await q.query(`update app.platform_staff set platform_role_id = $2, org_scope = $3, note = coalesce($4, note)
          where user_id = $1`, [userId, await roleId(q, next.roleKey), next.orgScope, body.note ?? null]);
        await writeScope(q, userId, next.orgScope, next.orgs);
        await bumpScopes(q, [before, next]);
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.staff.update', resourceType: 'user',
          resourceId: userId, details: { from: { roleKey: before.roleKey, orgScope: before.orgScope },
            to: { roleKey: next.roleKey, orgScope: next.orgScope } } });
        return readStaff(q, userId);
      });
    },

    /** Ends someone's staff role: their live support sessions end and they are signed out everywhere. */
    async revoke(actor, givenUserId, input) {
      const userId = idOf(givenUserId);
      const body = parseInput(revokeSchema, input);
      requirePlatform(actor, PERM);
      return run(async (q) => {
        const before = await requireStaff(q, actor, userId);
        if (before.roleKey === SUPER) await keepSuperAdmins(q, userId);
        const now = new Date(actor.ctx.now).toISOString();
        await q.query('update app.platform_staff set revoked_at = $2::timestamptz where user_id = $1', [userId, now]);
        await q.query(`update app.support_sessions set ended_at = $2::timestamptz, ended_reason = 'revoked_by_platform'
          where staff_user_id = $1 and ended_at is null`, [userId, now]);
        await q.query(`update app.users set is_platform_staff = false, security_version = security_version + 1
          where id = $1`, [userId]);
        await bumpScopes(q, [before]);
        await platformAudit(deps, actor, q, { orgId: null, action: 'platform.staff.revoke', resourceType: 'user',
          resourceId: userId, details: { roleKey: before.roleKey, reason: body.reason } });
      });
    },
  });
}

async function requireStaff(q, actor, userId) {
  if (!userId) throw refuse('NOT_FOUND', 404);
  notSelf(actor, userId);
  await q.query('select user_id from app.platform_staff where user_id = $1 for update', [userId]);
  const staff = await readStaff(q, userId);
  if (!staff) throw refuse('NOT_FOUND', 404);
  return staff;
}
