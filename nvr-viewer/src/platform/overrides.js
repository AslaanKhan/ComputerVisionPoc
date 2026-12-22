// Per-org overrides (spec §6.2, §6.4), shared by the platform console (features.js) and an integrator's
// reseller API (integrators.js): a switch goes through the planner on the org's effective values, under its
// ceiling (kill switches, platform-only, the parent), so dependent switches change together; a limit is a
// value. The caller authorises; this module checks the input, plans and writes.

import { FEATURES } from '../features/catalogue.js';
import { ceilingFor, planToggle } from '../features/dependencies.js';
import { readSnapshot } from '../policy/snapshot.js';
import { refuse } from './common.js';

/** The planner's refusal as a service error. */
export const blocked = (result) => refuse(result.code, 409, { blocker: result.blocker, blockedBy: result.blockedBy });

/** Other switches change too: the caller must have seen the list and confirmed. */
export function needsConfirm(result, confirmed) {
  if (result.needsConfirmation && confirmed !== true) {
    throw refuse('CONFIRMATION_REQUIRED', 409, { changes: result.changes },
      'Other features change with this one. Confirm to apply all of them.');
  }
}

/** VALIDATION about one field, as §12.9 has it: details.issues [{path, message}], the message as the error. */
const issue = (path, message) => refuse('VALIDATION', 400, { issues: [{ path, message }] }, message);

/**
 * A switch takes `on`, a limit takes `limit`; an expiry must be in the future.
 * @param {{ featureKey: string, on?: boolean, limit?: number|null, expiresAt?: string|null }} body
 * @param {number} now
 */
export function checkOverrideInput(body, now) {
  const kind = FEATURES[body.featureKey].kind;
  if ((kind === 'switch') !== (body.on !== undefined) || (kind === 'limit') !== (body.limit !== undefined)) {
    throw kind === 'switch' ? issue('on', 'Choose On or Off for this switch.') : issue('limit', 'Give a number, or no limit.');
  }
  const expiresAt = body.expiresAt ? Date.parse(body.expiresAt) : null;
  if (expiresAt !== null && expiresAt <= now) throw issue('expiresAt', 'Pick a date that hasn\'t passed.');
  return kind;
}

/** The org's effective entitlements, its parent's, and the kill switches (for the planner's ceiling). */
export async function orgState(q, org, now) {
  const own = await readSnapshot(q, { orgId: org.id, userId: null, now });
  const parent = org.parentOrgId ? (await readSnapshot(q, { orgId: org.parentOrgId, userId: null, now })).snapshot : null;
  const switchedOff = (await q.query('select feature_key from app.platform_switches where not enabled')).rows
    .map((r) => r.feature_key);
  return { entitlements: own.snapshot.entitlements, parent: parent?.entitlements ?? null, switchedOff };
}

/**
 * The override rows to write. capLimitToParent: a reseller may not hand out more than the parent has.
 * @returns {Promise<Array<{ key: string, on: boolean, limit?: number|null }>>}
 */
export async function overrideWrites(q, org, body, now, { capLimitToParent = false } = {}) {
  const state = await orgState(q, org, now);
  if (FEATURES[body.featureKey].kind === 'limit') {
    const own = state.parent?.get(body.featureKey);
    if (capLimitToParent && own && (own.enabled === false || (own.limit !== null && (body.limit === null || body.limit > own.limit)))) {
      throw refuse('ABOVE_PARENT', 409, { limit: own.enabled === false ? 0 : own.limit }, 'You cannot give more than your own plan has.');
    }
    return [{ key: body.featureKey, on: true, limit: body.limit }];
  }
  const ceiling = ceilingFor({ orgKind: org.kind, switchedOff: state.switchedOff, parent: state.parent });
  const result = planToggle({ current: state.entitlements, key: body.featureKey, on: body.on, ceiling });
  if (!result.ok) throw blocked(result);
  needsConfirm(result, body.confirm);
  return [{ key: body.featureKey, on: body.on }, ...result.changes.map((c) => ({ key: c.key, on: c.on }))];
}

/** Upserts the rows, each with the reason, the expiry and who set it. */
export async function writeOverrides(q, orgId, writes, { reason, expiresAt = null }, setBy) {
  for (const w of writes) {
    await q.query(`insert into app.org_feature_overrides (org_id, feature_key, enabled, limit_value, reason,
        expires_at, set_by) values ($1, $2, $3, $4, $5, $6, $7)
      on conflict (org_id, feature_key) do update set enabled = excluded.enabled, limit_value = excluded.limit_value,
        reason = excluded.reason, expires_at = excluded.expires_at, set_by = excluded.set_by, set_at = now()`,
    [orgId, w.key, w.on, w.limit ?? null, reason, expiresAt, setBy]);
  }
}
