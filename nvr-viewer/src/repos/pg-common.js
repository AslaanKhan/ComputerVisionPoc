// Shared plumbing of the Postgres repositories (spec §5.2): the scope every request-bound method takes,
// a few error checks, and the conversions between the JSON shapes and column types.

/**
 * What a request may see and change (spec §4.2): handed to db.tenant() as it is. JSON repositories
 * ignore it.
 * @typedef {{ orgIds: string[], writeOrgId?: string|null, userId?: string|null, requestId?: string|null }} Scope
 */

/** The SQLSTATE of a unique violation. */
const UNIQUE_VIOLATION = '23505';

/**
 * True for a unique violation, optionally of one constraint or index.
 * @param {unknown} err @param {string} [constraint]
 */
export function isUniqueViolation(err, constraint) {
  const e = /** @type {any} */ (err);
  if (e?.code !== UNIQUE_VIOLATION) return false;
  if (!constraint) return true;
  return e.constraint === constraint || String(e.message ?? '').includes(`"${constraint}"`);
}

/**
 * The org a write goes to: the scope's write org. A read-only scope cannot write at all.
 * @param {Scope} scope @returns {string}
 */
export function writeOrgOf(scope) {
  const org = scope?.writeOrgId;
  if (!org) throw new TypeError('this change needs a scope with a write org');
  return org;
}

/** @param {Date|string|null|undefined} v @returns {string|null} an ISO time with milliseconds */
export const isoOrNull = (v) => (v === null || v === undefined ? null : new Date(v).toISOString());

/** @param {unknown} v @returns {any} jsonb as an object (PGlite and pg both parse it; a string is parsed here) */
export const fromJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);

/**
 * Wall-clock times of the recordings ("2026-12-21T10:15:00", no zone) are kept in timestamptz
 * columns as if they were UTC, and read back the same way, so they come back unchanged.
 */
export const CLOCK_IN = (param) => `(${param}::timestamp at time zone 'UTC')`;
/** @param {string} column */
export const CLOCK_OUT = (column) => `to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS')`;
