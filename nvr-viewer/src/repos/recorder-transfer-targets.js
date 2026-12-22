// Where a recorder may be moved (GET /api/nvrs/:id/transfer-targets, the transfer dialog's choices). It asks
// what the move itself asks (recorder-transfer.js, authorizeMove), so the list offers only targets the move
// would accept:
//   - the source side: recorders.manage on the recorder as an active member (not through a grant);
//   - platform staff with platform.orgs.manage: every active org they look after, with all its sites;
//   - otherwise the source org's own customer orgs (active), when its plan has integrator.transfer: with all
//     their sites for someone holding customers.manage in the source org (as a member, decision 2026-12-22),
//     else with the sites where the person holds recorders.manage in that org (their own membership there).
// A permission that only waits for a fresh sign-in counts here: the move asks for one, and api.js asks the
// person again then. Read as nvr_system (systemFor('src/repos/recorder-transfer-targets.js')): a customer
// org's sites are not visible to the source org's scope.
import { can } from '../policy/can.js';
import { platformCanForOrg } from '../policy/platform.js';
import { featureDenyCode } from '../features/entitlements.js';
import { TenancyError } from '../tenancy/errors.js';
import { TRANSFER_FEATURE, checkSourceRights, integratorDecision } from './recorder-transfer.js';
import { FIND_RECORDER } from './recorder-transfer-sql.js';

/** At most this many target orgs are listed (platform staff may look after many). */
export const MAX_TARGET_ORGS = 200;

/** The active orgs that could take it: $1 the source org, $2 every org (staff) or only its customers. */
const CANDIDATE_ORGS = `select id, name, slug, parent_org_id from app.orgs
  where status = 'active' and id <> $1 and ($2 or parent_org_id = $1)
  order by lower(name), id limit ${MAX_TARGET_ORGS}`;
const SITES_OF = 'select id, org_id, name from app.sites where org_id = any($1::uuid[]) order by lower(name), id';

/** Allowed now, or allowed once the person signs in again (the move asks for that itself). */
const allowedOrFresh = (decision) => decision.allow || decision.code === 'STEP_UP_REQUIRED';

/**
 * @typedef {{ org: { id: string, name: string, slug: string }, sites: { id: string, name: string }[] }} TransferTarget
 */

/**
 * @param {{ sys: import('../db/tx.js').SystemDb }} deps
 */
export function createTransferTargets({ sys }) {
  if (sys === null || typeof sys !== 'object') throw new TypeError('the transfer targets need sys');

  /**
   * @param {{ recorderId: string, actor: import('../tenancy/actor.js').Actor,
   *   snapshotOf: (orgId: string) => Promise<import('../policy/can.js').PolicySnapshot|null> }} input
   *   snapshotOf: the same person's policy snapshot in another org
   * @returns {Promise<{ items: TransferTarget[], inPlan: boolean }>}
   *   inPlan: the source org's plan has integrator.transfer (false: only platform staff can move it)
   */
  async function list({ recorderId, actor, snapshotOf }) {
    const staffMay = Boolean(actor?.principal?.staff);
    const read = await sys.system('platform-console', async (q) => {
      const rec = (await q.query(FIND_RECORDER, [String(recorderId)])).rows[0];
      if (!rec) return null;
      const orgs = (await q.query(CANDIDATE_ORGS, [rec.org_id, staffMay])).rows;
      const sites = orgs.length ? (await q.query(SITES_OF, [orgs.map((o) => o.id)])).rows : [];
      return { rec, orgs, sites };
    });
    if (!read || actor?.snapshot?.org?.id !== read.rec.org_id) throw new TenancyError('NOT_FOUND');
    checkSourceRights(actor, read.rec);
    const inPlan = !featureDenyCode(actor.snapshot.entitlements?.get(TRANSFER_FEATURE));
    const items = [];
    for (const org of read.orgs) {
      const sites = read.sites.filter((s) => s.org_id === org.id);
      const allowed = await sitesAllowed(actor, read.rec, { org, sites, inPlan, snapshotOf });
      if (allowed.length) items.push(Object.freeze({ org: Object.freeze({ id: org.id, name: org.name, slug: org.slug }), sites: allowed }));
    }
    return Object.freeze({ items: Object.freeze(items), inPlan });
  }

  return Object.freeze({ list });
}

/** The sites of one candidate org the person may put the recorder in. */
async function sitesAllowed(actor, rec, { org, sites, inPlan, snapshotOf }) {
  const named = (s) => Object.freeze({ id: s.id, name: s.name });
  const staff = platformCanForOrg(actor.principal, 'platform.orgs.manage', { id: org.id, parentOrgId: org.parent_org_id }, actor.ctx);
  if (allowedOrFresh(staff)) return sites.map(named);
  if (!inPlan || org.parent_org_id !== rec.org_id || !sites.length) return [];
  if (allowedOrFresh(integratorDecision(actor, rec.org_id))) return sites.map(named);
  const snap = await snapshotOf(org.id);
  if (snap?.org?.id !== org.id) return [];
  return sites
    .filter((s) => allowedOrFresh(can(actor.principal, 'recorders.manage', { type: 'site', orgId: org.id, siteId: s.id }, actor.ctx, snap)))
    .map(named);
}
