// Route access declarations (user-management spec §9.1). Every route carries an `access` field and
// the router refuses to start without one. `PUBLIC` is the short, reviewed list of routes anyone may
// call; `LEGACY_ANY` is the placeholder of milestone M0 (any principal; the legacy one is the only
// one until sign-in exists). Real routes declare `{ perm, resource, filter? }` instead.

/**
 * @typedef {{ public: true }} PublicAccess
 * @typedef {{ legacyAny: true }} LegacyAnyAccess
 * @typedef {{ perm: string, resource: unknown, filter?: boolean, also?: readonly string[] }} PermAccess
 * @typedef {PublicAccess|LegacyAnyAccess|PermAccess} RouteAccess
 */

/** @type {Readonly<PublicAccess>} No principal needed (sign-in pages, static files). */
export const PUBLIC = Object.freeze({ public: true });

/** @type {Readonly<LegacyAnyAccess>} Any principal; replaced by real permissions in T0.17. */
export const LEGACY_ANY = Object.freeze({ legacyAny: true });

/**
 * Whether a value can be a route's access declaration.
 * @param {unknown} access
 * @returns {boolean}
 */
export const isAccessDeclaration = (access) => Boolean(access) && typeof access === 'object';
