// The shapes can() returns (spec §8.1): frozen allow and deny decisions, and the HTTP status of each deny
// code.

/**
 * @typedef {'NOT_FOUND'|'FEATURE_DISABLED_PLATFORM'|'NOT_IN_PLAN'|'PARENT_CEILING'|'PERMISSION_DENIED'|
 *   'OUTSIDE_SCHEDULE'|'OUTSIDE_VALIDITY'|'IP_NOT_ALLOWED'|'SUPPORT_READ_ONLY'|'STEP_UP_REQUIRED'|
 *   'ORG_SUSPENDED'|'LIMIT_REACHED'|'PLAYBACK_TOO_OLD'|'MFA_SETUP_REQUIRED'} DenyCode
 */
/**
 * @typedef {Readonly<{ playbackFrom: number|null, playbackTo?: number|null, until: number|null,
 *   readOnly: boolean }>} Obligations  playbackFrom/To: the oldest/newest moment of recordings allowed;
 *   until: when this right lapses (null: not before the session ends); readOnly: a read-only support session.
 */
/** @typedef {Readonly<{ allow: true, obligations: Obligations }>} Allow */
/**
 * @typedef {Readonly<{ allow: false, code: DenyCode, status: 401|403|404|409, feature?: string,
 *   method?: 'passkey'|'totp' }>} Deny
 */
/** @typedef {Allow | Deny} Decision */

/** @type {Readonly<Record<DenyCode, 401|403|404|409>>} */
export const DENY_STATUS = Object.freeze({
  NOT_FOUND: 404,
  FEATURE_DISABLED_PLATFORM: 403,
  NOT_IN_PLAN: 403,
  PARENT_CEILING: 403,
  PERMISSION_DENIED: 403,
  OUTSIDE_SCHEDULE: 403,
  OUTSIDE_VALIDITY: 403,
  IP_NOT_ALLOWED: 403,
  SUPPORT_READ_ONLY: 403,
  STEP_UP_REQUIRED: 401,
  ORG_SUSPENDED: 403,
  LIMIT_REACHED: 409,
  PLAYBACK_TOO_OLD: 403,
  // The org requires 2FA and this session has none (src/web/two-factor-gate.js).
  MFA_SETUP_REQUIRED: 403,
});

/**
 * @param {DenyCode} code
 * @param {{ feature?: string, method?: 'passkey'|'totp' }} [extra]
 * @returns {Deny}
 */
export function deny(code, extra = {}) {
  const status = DENY_STATUS[code];
  if (!status) throw new Error(`unknown deny code: ${code}`);
  return Object.freeze({ allow: false, code, status, ...extra });
}

/**
 * @param {Partial<Obligations>} [obligations]
 * @returns {Allow}
 */
export function allow(obligations = {}) {
  return Object.freeze({
    allow: true,
    obligations: Object.freeze({ playbackFrom: null, until: null, readOnly: false, ...obligations }),
  });
}
