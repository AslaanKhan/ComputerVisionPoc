// Validation of the tenant context handed to db.tenant() (spec §4.2). The org list comes from the
// policy decision, never from the client, but it is still checked here: a malformed value must never
// reach set_config, where a comma inside one "id" would widen what row-level security lets through.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const REQUEST_ID = /^[\x21-\x7e]{1,128}$/; // printable ASCII, no spaces or control characters
const MAX_ORGS = 64;

/**
 * @typedef {{ userId?: string|null, orgIds: string[], writeOrgId?: string|null, requestId?: string|null }} TenantContext
 * @typedef {{ userId: string, orgIds: string, writeOrgId: string, requestId: string }} TenantSettings
 */

/** @param {unknown} v */
const isUuid = (v) => typeof v === 'string' && UUID.test(v);

/**
 * Checks a tenant context and turns it into the four strings set_config receives ('' = none).
 * @param {TenantContext} ctx
 * @returns {TenantSettings}
 * @throws {TypeError} when any field is malformed; the message never echoes the values
 */
export function tenantSettings(ctx) {
  if (!ctx || typeof ctx !== 'object') throw new TypeError('tenant context must be an object');
  const { userId = null, orgIds, writeOrgId = null, requestId = null } = ctx;
  if (!Array.isArray(orgIds) || orgIds.length > MAX_ORGS || !orgIds.every(isUuid)) {
    throw new TypeError(`tenant context orgIds must be an array of at most ${MAX_ORGS} lowercase uuids`);
  }
  if (userId !== null && userId !== '' && !isUuid(userId)) throw new TypeError('tenant context userId must be a uuid');
  if (writeOrgId !== null && writeOrgId !== '' && !orgIds.includes(writeOrgId)) {
    throw new TypeError('tenant context writeOrgId must be one of orgIds');
  }
  if (requestId !== null && requestId !== '' && (typeof requestId !== 'string' || !REQUEST_ID.test(requestId))) {
    throw new TypeError('tenant context requestId must be 1-128 printable ASCII characters');
  }
  return {
    userId: userId ?? '',
    orgIds: orgIds.join(','),
    writeOrgId: writeOrgId ?? '',
    requestId: requestId ?? '',
  };
}

/** The context of db.query(): nobody, no org, read only. */
export const EMPTY_CONTEXT = Object.freeze({ orgIds: Object.freeze([]) });
