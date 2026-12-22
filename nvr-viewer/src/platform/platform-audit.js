// The platform audit log for the console (spec §12.4 GET /api/platform/audit): platform-visible rows of the
// orgs in the staff member's scope (every org for scope 'all'). The rows and the filters are the audit
// module's (src/audit/query.js); here only the permission and the scope.

import { readPlatformAudit } from '../audit/query.js';
import { checkPlatformDeps, requirePlatform } from './common.js';

/**
 * The staff member's orgs for readPlatformAudit: every org for scope 'all', else the listed ones, with the
 * customer orgs only of the entries that include their children.
 * @param {import('../policy/platform.js').StaffScope} staff
 * @returns {{ orgIds: string[]|null, withChildren?: string[] }}
 */
const auditScope = (staff) => {
  if (staff.orgScope === 'all') return { orgIds: null };
  const entries = [...(staff.orgs?.entries() ?? [])];
  return { orgIds: entries.map(([id]) => id), withChildren: entries.filter(([, kids]) => kids === true).map(([id]) => id) };
};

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
      return deps.sys.system('platform-console', (q) => readPlatformAudit(q, auditScope(actor.principal.staff), filters));
    },
  });
}
