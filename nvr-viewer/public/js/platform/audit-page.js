/**
 * Platform console › Audit log (spec §12.4 GET /api/platform/audit, platform.audit.read): the rows of
 * the orgs this staff member looks after, filtered and paged as the org log is (from, to, person,
 * action, resource, a page of 50 to 200), with the organisation of each row. It is the org page's
 * audit view (org/audit-page.js) with the platform route as its source; there is no CSV download here.
 */
import { createAuditPage } from '../org/audit-page.js';

const PAGE_SIZES = Object.freeze([50, 100, 200]);

/**
 * The org names for the Organisation column, read once; a failed read leaves the column with a plain word.
 * @param {{ allOrgs: () => Promise<{ id: string, name: string }[]> }} api
 */
function orgNames(api) {
  let names = new Map();
  let loading = null;
  return {
    load: () => {
      loading ??= api.allOrgs().then((orgs) => { names = new Map(orgs.map((o) => [o.id, o.name])); }, () => undefined);
      return loading;
    },
    nameOf: (id) => (id ? names.get(id) ?? 'An organisation' : 'The platform'),
  };
}

/**
 * @param {HTMLElement} root
 * @param {{ api: ReturnType<typeof import('./platform-api.js').createPlatformApi> }} deps
 */
export function createPlatformAuditPage(root, { api }) {
  const names = orgNames(api);
  const page = createAuditPage(root, {
    source: { title: 'Audit log', read: (q) => api.audit(q), exportUrl: null, orgName: names.nameOf, pageSizes: [...PAGE_SIZES] },
  });
  return Object.freeze({
    enter: async () => {
      await names.load();
      return page.enter();
    },
  });
}
