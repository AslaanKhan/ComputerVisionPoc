// Platform permissions (spec §8.3): held only through platform_staff, never through an org role. Staff
// are not limited to child orgs: their scope is every org, or a chosen list (each optionally with that
// integrator's customer orgs).

import { getPermission } from './permissions.js';
import { getPlatformRole } from './roles.js';
import { allow, deny } from './decision.js';
import { frozenSet } from './frozen.js';

/** A sensitive action needs a sign-in within this window (step-up). */
export const STEP_UP_WINDOW_MS = 10 * 60e3;
/** These need the step-up to have been made with a passkey. */
export const PASSKEY_PERMS = frozenSet(['platform.breakGlass', 'platform.killSwitch',
  'platform.staff.manage']);

/**
 * @typedef {{ roleKey: string, platformPerms: ReadonlySet<string>, orgScope: 'all'|'list',
 *   orgs: ReadonlyMap<string, boolean> }} StaffScope  orgs: org id -> include its children
 */

/**
 * Do the staff record and its built-in platform role both hold the permission? Checked on every call,
 * so taking a permission off the record (or the role) takes effect at once.
 * @param {StaffScope | undefined} staff
 * @param {string} perm
 * @returns {boolean}
 */
export function staffHolds(staff, perm) {
  if (!staff) return false;
  return Boolean(getPlatformRole(staff.roleKey)?.platformPerms.has(perm) && staff.platformPerms?.has(perm));
}

/**
 * Was the principal's last sign-in recent enough for a sensitive action?
 * @param {{ authAt?: number }} principal
 * @param {number} now
 * @returns {boolean}
 */
export function isFreshAuth(principal, now) {
  const at = principal.authAt;
  // A sign-in time in the future is a bad clock or a forged value, never a fresh sign-in.
  return Number.isFinite(at) && at <= now && now - at <= STEP_UP_WINDOW_MS;
}

/**
 * Does the staff member's org scope cover this org (directly, or through a listed parent that includes
 * its children)?
 * @param {StaffScope | undefined} staff
 * @param {{ id: string, parentOrgId?: string|null }} org
 * @returns {boolean}
 */
export function staffCoversOrg(staff, org) {
  if (!staff) return false;
  if (staff.orgScope === 'all') return true;
  if (staff.orgScope !== 'list' || !staff.orgs) return false;
  if (staff.orgs.has(org.id)) return true;
  return Boolean(org.parentOrgId) && staff.orgs.get(org.parentOrgId) === true;
}

/**
 * @param {import('./can.js').Principal & { staff?: StaffScope, support?: { mode: string } }} principal
 * @param {string} perm  a platform permission
 * @param {{ now: number }} ctx
 * @returns {import('./decision.js').Decision}
 */
export function platformCan(principal, perm, ctx) {
  const P = getPermission(perm);
  if (P.scope !== 'platform') throw new Error(`${perm} is not a platform permission`);
  const staff = principal.kind === 'user' ? principal.staff : undefined;
  if (!staff || principal.support?.mode === 'impersonate') return deny('PERMISSION_DENIED');
  if (!staffHolds(staff, perm)) return deny('PERMISSION_DENIED');
  if (P.isSensitive && !isFreshAuth(principal, ctx.now)) return deny('STEP_UP_REQUIRED');
  if (PASSKEY_PERMS.has(perm) && !principal.amr?.includes('webauthn')) {
    return deny('STEP_UP_REQUIRED', { method: 'passkey' });
  }
  return allow();
}

/**
 * An org-targeted platform action (enter, impersonate, break-glass…): platformCan plus the staff
 * member's org scope. An org outside the scope is not found.
 * @param {Parameters<typeof platformCan>[0]} principal
 * @param {string} perm
 * @param {{ id: string, parentOrgId?: string|null }} org
 * @param {{ now: number }} ctx
 * @returns {import('./decision.js').Decision}
 */
export function platformCanForOrg(principal, perm, org, ctx) {
  const decision = platformCan(principal, perm, ctx);
  if (!decision.allow) return decision;
  return staffCoversOrg(principal.staff, org) ? decision : deny('NOT_FOUND');
}
