// Route access declarations (user-management spec §9.1). Every route carries an `access` field and
// the router refuses to start without one. `PUBLIC` is the short, reviewed list of routes anyone may
// call; `LEGACY_ANY` is the placeholder of milestone M0 (the legacy principal only, the one there is
// until sign-in exists). Real routes declare `{ perm, resource, filter? }` instead.

/**
 * @typedef {{ public: true }} PublicAccess
 * @typedef {{ signedIn: true }} SignedInAccess
 * @typedef {{ legacyAny: true }} LegacyAnyAccess
 * @typedef {{ perm: string, resource: unknown, filter?: boolean, anyCamera?: boolean,
 *   also?: readonly string[] | ((arg: object) => readonly string[]), owner?: { orPerm: string },
 *   feature?: string, whenOff?: { status: number, code: string, error: string } }} PermAccess
 *   resource: a resolver (src/web/resolvers.js) or a constant; filter: a list the handler filters
 *   item by item with ctx.can; anyCamera: allowed when any camera of the resource is; also: more
 *   permissions needed on the same resource; owner: the row's creator may, others need orPerm
 *   (filter, anyCamera and owner are enforced with real principals, milestone M3)
 * @typedef {PublicAccess|SignedInAccess|LegacyAnyAccess|PermAccess} RouteAccess
 */

/** @type {Readonly<PublicAccess>} No principal needed (sign-in pages, static files). */
export const PUBLIC = Object.freeze({ public: true });

/** @type {Readonly<SignedInAccess>} Any signed-in principal, no particular permission. */
export const SIGNED_IN = Object.freeze({ signedIn: true });

/** @type {Readonly<LegacyAnyAccess>} The legacy principal only; replaced by real permissions in T0.17. */
export const LEGACY_ANY = Object.freeze({ legacyAny: true });

/**
 * Whether a value can be a route's access declaration.
 * @param {unknown} access
 * @returns {boolean}
 */
export const isAccessDeclaration = (access) => Boolean(access) && typeof access === 'object';
