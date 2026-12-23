// The org and platform services and their routes (spec §6, §7, §11; T3.x, T7, T12), for the Postgres stack:
// the tenancy services (orgs, members, roles, sites, groups, grants, the audit log), the platform console
// (orgs, features, staff, support sessions, integrators, fleet, platform audit), and identity lane B's
// org-side parts (invitations, API keys, member reset links). Each module gets its own system() capability
// from caps (src/server.js makes them; test/db-system-callers.test.js). Built only with sign-in required.
import { createOrgsService as createTenancyOrgs } from '../tenancy/orgs.js';
import { createMembersService } from '../tenancy/members.js';
import { createRolesService } from '../tenancy/roles.js';
import { createSitesService } from '../tenancy/sites.js';
import { createGroupsService } from '../tenancy/groups.js';
import { createGrantsService } from '../tenancy/grants.js';
import { createAccessService } from '../tenancy/access.js';
import { createEffectiveAccess } from '../tenancy/effective-access.js';
import { createSharedWithMe } from '../tenancy/shared.js';
import { createUsageService } from '../tenancy/usage.js';
import { createAuditLog } from '../audit/query.js';
import { createMfaSummary } from '../identity/mfa-summary.js';
import { createInvitations } from '../identity/invitations.js';
import { createShareEmail } from '../identity/share-email.js';
import { shareEmailRoutes } from '../web/share-email-routes.js';
import { createApiKeys, apiKeySource } from '../identity/api-keys.js';
import { createMemberResetLinks } from '../identity/member-reset.js';
import { createOrgsService as createPlatformOrgs } from '../platform/orgs.js';
import { createFeaturesService } from '../platform/features.js';
import { createStaffService } from '../platform/staff.js';
import { createPlatformAudit } from '../platform/platform-audit.js';
import { createSupportSessions } from '../platform/support-sessions.js';
import { createSupportGate, createOrgApprovals } from '../platform/approvals.js';
import { createBreakGlassCheck } from '../platform/break-glass.js';
import { createIntegratorService } from '../platform/integrators.js';
import { createFleetService } from '../platform/fleet.js';
import { createOrgSupport } from '../platform/org-support.js';
import { createOrgDeletion } from '../platform/org-deletion.js';
import { orgRoutes } from '../web/org-routes.js';
import { memberRoutes } from '../web/member-routes.js';
import { roleRoutes } from '../web/role-routes.js';
import { siteRoutes } from '../web/site-routes.js';
import { recorderSiteRoutes } from '../web/recorder-site-routes.js';
import { groupRoutes } from '../web/group-routes.js';
import { grantRoutes } from '../web/grant-routes.js';
import { accessRoutes } from '../web/access-routes.js';
import { auditRoutes } from '../web/audit-routes.js';
import { usageRoutes } from '../web/usage-routes.js';
import { permissionRoutes } from '../web/permission-routes.js';
import { apiKeyRoutes } from '../web/apikey-routes.js';
import { invitationRoutes } from '../web/invitation-routes.js';
import { memberResetRoutes } from '../web/member-reset-routes.js';
import { allPlatformRoutes } from '../web/platform-routes.js';
import { createBootstrap } from '../platform/bootstrap.js';
import { setupRoutes } from '../web/setup-routes.js';

/** The modules that hold a system() capability here; src/server.js makes one for each. */
export const ORG_SERVICE_MODULES = Object.freeze([
  'src/platform/orgs.js', 'src/platform/features.js', 'src/platform/staff.js', 'src/platform/platform-audit.js',
  'src/platform/integrators.js', 'src/platform/fleet.js', 'src/platform/org-support.js',
  'src/identity/mfa-summary.js', 'src/identity/invitations.js', 'src/identity/api-keys.js', 'src/identity/share-email.js',
]);

/**
 * The platform services the jobs need even with sign-in off: support sessions and org deletion.
 * @param {{ caps: Record<string, any>, audit: object, outbox?: object, orgKeys: { forgetKeys: Function },
 *   publicUrl: string }} input
 */
export function createPlatformCore({ caps, audit, outbox, orgKeys, publicUrl }) {
  const deps = (file) => ({ sys: caps[`src/platform/${file}`], audit, notify: outbox });
  // No capability: the check runs in the transaction of the gate that calls it.
  const breakGlass = createBreakGlassCheck({ audit, notify: outbox });
  const gate = createSupportGate({ ...deps('approvals.js'), publicUrl, breakGlass });
  return Object.freeze({
    deps,
    sessions: createSupportSessions({ ...deps('support-sessions.js'), gate }),
    deletion: createOrgDeletion({ ...deps('org-deletion.js'), forgetKeys: orgKeys.forgetKeys }),
  });
}

/** The tenancy services and their routes (§6, §7). */
function tenancyRoutes({ db, caps, audit, platformAudit, offHere, closer }) {
  const deps = { db, audit };
  const sites = createSitesService(deps);
  return [
    ...orgRoutes({ orgs: createTenancyOrgs(deps) }),
    ...memberRoutes({ members: createMembersService({ ...deps, afterRemoval: closer.afterRemoval }), mfaSummary: createMfaSummary({ sys: caps['src/identity/mfa-summary.js'] }) }),
    ...roleRoutes({ roles: createRolesService(deps) }),
    ...siteRoutes({ sites }),
    ...recorderSiteRoutes({ sites }), // PUT /api/nvrs/:id/site: a recorder moved to another site of its org
    ...groupRoutes({ groups: createGroupsService(deps) }),
    ...grantRoutes({ grants: createGrantsService(deps), shared: createSharedWithMe({ db }) }),
    ...accessRoutes({ access: createAccessService(deps), effective: createEffectiveAccess(deps) }),
    ...auditRoutes({ auditLog: createAuditLog(deps), platformAudit }),
    ...usageRoutes({ usage: createUsageService(deps) }),
    ...permissionRoutes({ offHere }),
  ];
}

/** The platform console's routes (T12): orgs, features, staff, support, integrators, org-side support. */
function platformRoutes({ db, audit, core, orgKeys, identity, publicUrl, passkeysAvailable, fleetStatus, platformAudit }) {
  const { deps } = core;
  return allPlatformRoutes({
    orgs: createPlatformOrgs({ ...deps('orgs.js'), publicUrl, orgKeys }),
    deletion: core.deletion,
    features: createFeaturesService(deps('features.js')),
    staff: createStaffService({ ...deps('staff.js'), passkeysAvailable }),
    audit: platformAudit,
    sessions: core.sessions,
    integrators: createIntegratorService({ ...deps('integrators.js'), publicUrl, orgKeys }),
    fleet: createFleetService({ sys: deps('fleet.js').sys, status: fleetStatus }),
    orgSupport: createOrgSupport({ db, audit, sys: deps('org-support.js').sys }),
    approvals: createOrgApprovals({ db, audit }),
    cookies: identity.cookies,
  });
}

/**
 * Every org and platform route, and the API-key principal source (a Bearer header).
 * @param {{ db: import('../db/tx.js').Db, caps: Record<string, any>, audit: object, outbox: object,
 *   core: ReturnType<typeof createPlatformCore>, orgKeys: import('../crypto/org-keys.js').OrgKeys, identity: object, recovery: object|null, publicUrl: string,
 *   passkeysAvailable: boolean, fleetStatus?: (publicIds: string[]) => Promise<Map<string, boolean>>|null,
 *   now: () => number, delivers?: boolean, offHere?: ReadonlySet<string> }} input  delivers: a real mail provider (else links
 *   are shown to the admin); offHere: features this server does not run (src/features/server-off.js)
 * @returns {{ routes: import('../web/http-utils.js').Route[], sources: Function[] }}
 */
export function createOrgServices(input) {
  const { db, caps, audit, outbox, identity, recovery, publicUrl, now, delivers = false } = input;
  const platformAudit = createPlatformAudit(input.core.deps('platform-audit.js'));
  // Sharing by email: a grant, or a link that makes the account first (accepted through the invitation routes).
  const shares = createShareEmail({ db, sys: caps['src/identity/share-email.js'], grants: createGrantsService({ db, audit }),
    throttle: identity.throttle, publicUrl, audit });
  const invitations = createInvitations({
    db, sys: caps['src/identity/invitations.js'], outbox, sessions: identity.sessions, throttle: identity.throttle, publicUrl, audit, delivers,
    shares,
  });
  const apiKeys = createApiKeys({ db, sys: caps['src/identity/api-keys.js'], throttle: identity.throttle, audit, now });
  const routes = [
    ...tenancyRoutes({ db, caps, audit, platformAudit, offHere: input.offHere, closer: input.closer }),
    ...platformRoutes({ ...input, platformAudit }),
    ...apiKeyRoutes({ apiKeys }),
    ...invitationRoutes({ invitations, cookies: identity.cookies, now }),
    ...shareEmailRoutes({ shares }),
    ...(recovery ? memberResetRoutes({ resets: createMemberResetLinks({ db, recovery, audit }) }) : []),
    // The first-run link scripts/bootstrap.js prints (§11.1).
    ...setupRoutes({ bootstrap: createBootstrap({ sys: caps['src/platform/bootstrap.js'], publicUrl, sessions: identity.sessions,
      hasher: identity.hasher, audit, now }), sessions: identity.sessions, cookies: identity.cookies, now }),
  ];
  // context.js hands each source the request, the time and the client's address (after proxy trust).
  const bearer = (req, _at, ip) => apiKeySource({ apiKeys, ipOf: () => ip })(req);
  return { routes, sources: [bearer] };
}
