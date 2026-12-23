/**
 * For a signed-in person only: the org switcher and the Settings pages for sites, members, groups,
 * roles and the audit log (spec §13). Loaded by auth/boot.js after the app; with sign-in off it never loads.
 */
import { createOrgApi } from './org-api.js';
import { startOrgSwitcher } from './org-switcher.js';
import { startSettingsPages } from './settings-pages.js';
import { startNoOrg } from './no-org.js';

const PAGES = Object.freeze({
  sites: async () => (await import('./sites-page.js')).createSitesPage,
  members: async () => (await import('./members-page.js')).createMembersPage,
  groups: async () => (await import('./groups-page.js')).createGroupsPage,
  sharing: async () => (await import('../share/sharing-page.js')).createSharingPage,
  links: async () => (await import('../share/links.js')).createLinksPage,
  roles: async () => (await import('./roles-page.js')).createRolesPage,
  audit: async () => (await import('./audit-page.js')).createAuditPage,
  usage: async () => (await import('./usage-page.js')).createUsagePage,
  security: async () => (await import('./support-access-page.js')).createSupportAccessPage,
  'api-keys': async () => (await import('./api-keys-page.js')).createApiKeysPage,
  customers: async () => (await import('./customers-page.js')).createCustomersPage,
});

/** A page whose code loads the first time it is opened. */
function lazyPage(sub, root, deps) {
  let page = null;
  return {
    enter: async () => {
      if (!page) page = (await PAGES[sub]())(root, deps);
      page.enter();
    },
  };
}

/**
 * @param {{ caps: object, request: Function, session: { me: object } }} deps
 */
export function startOrg({ caps, request, session }) {
  const api = createOrgApi(request);
  const deps = { api, caps, meId: session.me?.user?.id };
  // In no organisation (only shares): no switcher, and Home says so (no-org.js).
  if (caps.current()?.noOrg) startNoOrg({ caps, api, closed: session.me?.closedOrg ?? null });
  else startOrgSwitcher({ api, caps, me: session.me });
  startSettingsPages({ caps, makePage: (sub, root) => lazyPage(sub, root, deps) });
  // Staff only: customers never load the console's code.
  if (caps.current()?.platformPerms?.length) {
    // If the console's code can't load, the entry is left out and the rest of the app still works.
    import('../platform/platform-start.js').then((m) => m.startPlatform({ caps, request })).catch(() => undefined);
  }
}
