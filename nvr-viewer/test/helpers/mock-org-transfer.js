// Handing a recorder to another org, for the org mock, shaped as src/web/transfer-routes.js answers:
// - GET  /api/nvrs/:id/transfer-targets -> { items: [{ org: {id, name, slug}, sites: [{id, name}] }], inPlan }
//   (recorders.manage; inPlan: the active org's plan has integrator.transfer; staff with
//   platform.orgs.manage see the targets whatever the plan);
// - POST /api/nvrs/:id/transfer { toOrgId, toSiteId } (strict) -> the move's summary; 400 VALIDATION with the
//   route's words for a bad body, 404 for a place not offered, 403 NOT_IN_PLAN {feature}, or the refusal a
//   test sets in state.transferRefusal (LIMIT_REACHED {limit, used}, STALE…).
// The integrator org (o2) is the one with integrator.transfer, as in the real Integrator plan.
import { fail, notInPlan, ok } from './mock-envelope.js';
import { INTEGRATOR } from './mock-org-customers.js';

const NOT_FOUND = fail(404, 'NOT_FOUND', 'Not found.');
const BAD_BODY = fail(400, 'VALIDATION', 'Choose the organisation and the site to move this recorder to.');

export function transferState() {
  return {
    transferTargets: [
      { org: { id: 'o3', name: 'Beta Stores', slug: 'beta-stores' }, sites: [{ id: 's-bs-back', name: 'Back office' }, { id: 's-bs-floor', name: 'Shop floor' }] },
      { org: { id: 'o4', name: 'Cafe Lumen', slug: 'cafe-lumen' }, sites: [{ id: 's-cl-main', name: 'Main room' }] },
    ],
    transferRefusal: null,
    transfers: [],
  };
}

/** The org mock's transfer routes over its state (recorders from mock-org-tenancy.js). */
export function transferHandlers(state) {
  const inPlan = () => state.activeOrg === INTEGRATOR;
  const staff = () => state.platformPerms.includes('platform.orgs.manage');
  const mayManage = () => state.orgPerms.includes('recorders.manage');
  const recorderOf = (id) => state.recorders.find((r) => r.id === id);
  return [
    ['GET', /^api\/nvrs\/([a-f0-9]{8})\/transfer-targets$/, (m) => {
      if (!recorderOf(m[1])) return NOT_FOUND;
      if (!mayManage()) return fail(403, 'PERMISSION_DENIED', 'You do not have permission to do that.');
      return ok({ items: inPlan() || staff() ? state.transferTargets : [], inPlan: inPlan() });
    }],
    ['POST', /^api\/nvrs\/([a-f0-9]{8})\/transfer$/, (m, body) => {
      const keys = Object.keys(body ?? {});
      if (typeof body?.toOrgId !== 'string' || typeof body?.toSiteId !== 'string' || keys.some((k) => !['toOrgId', 'toSiteId'].includes(k))) return BAD_BODY;
      const recorder = recorderOf(m[1]);
      if (!recorder) return NOT_FOUND;
      if (!mayManage()) return fail(403, 'PERMISSION_DENIED', 'You do not have permission to do that.');
      if (!inPlan() && !staff()) return notInPlan('integrator.transfer');
      const target = state.transferTargets.find((t) => t.org.id === body.toOrgId);
      if (!target?.sites.some((s) => s.id === body.toSiteId)) return NOT_FOUND;
      if (state.transferRefusal) return state.transferRefusal;
      state.recorders = state.recorders.filter((r) => r.id !== recorder.id);
      state.transfers.push({ recorderId: recorder.id, ...body });
      return ok({
        recorderId: recorder.id, fromOrgId: state.activeOrg, toOrgId: body.toOrgId, toSiteId: body.toSiteId,
        moved: { cameras: 4, bookmarks: 1, clips: 2, evidence: 0, settingsChanges: 0, settingsSnapshots: 0 },
        removed: { grants: 1, shareLinks: 0, tours: 0 }, viewsChanged: 1, toursChanged: 0,
      });
    }],
  ];
}
