// The platform audit log for the console (spec §12.4 GET /api/platform/audit): platform-visible rows of the
// orgs in the staff member's scope (every org for scope 'all'). The rows and the filters are the audit
// module's (src/audit/query.js); here only the permission and the scope.

import { readPlatformAudit } from '../audit/query.js';
import { checkPlatformDeps, requirePlatform } from './common.js';

/**
 * The staff member's orgs for readPlatformAudit: null for every org, else the listed ones. readPlatformAudit
 * adds each listed org's customer orgs, also for an entry without include_children (open point, DB lane).
 * @param {import('../policy/platform.js').StaffScope} staff
 * @returns {string[]|null}
 */
const scopeOrgIds = (staff) => (staff.orgScope === 'all' ? null : [...(staff.orgs?.keys() ?? [])]);

/** @param {import('./common.js').PlatformDeps} deps  sys: the capability of this module */
export function createPlatformAudit(deps) {
  checkPlatformDeps(deps);
  return Object.freeze({
    /**
     * @param {import('./common.js').StaffActor} actor
     * @param {Record<string, unknown>} [filters]  as the org log: from, to, actor, action, resource, cursor, limit
     */
    async list(actor, filters = {}) {
      requirePlatform(actor, 'platform.audit.read');
      return deps.sys.system('platform-console', (q) => readPlatformAudit(q, { orgIds: scopeOrgIds(actor.principal.staff) }, filters));
    },
  });
}
