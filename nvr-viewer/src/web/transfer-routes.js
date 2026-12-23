// POST /api/nvrs/:id/transfer {toOrgId, toSiteId}: moves a saved recorder to a site of another org
// (src/repos/recorder-transfer.js, T7.7, the data part). The access layer checks recorders.manage on the
// recorder in the org the request acts in; the service checks the target side (recorders.manage on the
// target site, or platform staff with platform.orgs.manage), the integrator.transfer plan feature and
// limit.recorders, and answers TenancyErrors (403, 404, 409) through the envelope.
// GET /api/nvrs/:id/transfer-targets -> {items: [{org: {id, name, slug}, sites: [{id, name}]}], inPlan}: the orgs
// and sites the same person may move it to (src/repos/recorder-transfer-targets.js), for the transfer dialog.
import { z } from 'zod';
import { uuid } from '../tenancy/validate.js';
import { fail, ok, readParsed } from './http-utils.js';
import { recorderParam } from './resolvers.js';
import { actorOf, answering } from './tenancy-route-kit.js';
import { MFA_SETUP_REQUIRED_TEXT, twoFactorGate } from './two-factor-gate.js';

const bodySchema = z.object({ toOrgId: uuid, toSiteId: uuid }).strict();
/** The body, checked once per request (readParsed shares it). */
const parseBody = (body) => bodySchema.safeParse(body);

/**
 * Only a signed-in person, as themselves, moves recorders: their own rights in the target org are judged.
 * No support session of any kind (staff or an integrator entering bring rights that are not their own).
 */
const actsAsThemselves = (context) => context?.principal?.kind === 'user' && !context.principal.support && Boolean(context.snap);
/** The target org's own require-2FA (two-factor-gate.js) holds for a move into it, as for a request there. */
const twoFactorRefused = (principal, snap) => twoFactorGate(principal, snap) !== null;
const refuse = (res) => fail(res, 403, 'You do not have permission to do that.', { code: 'PERMISSION_DENIED' });

/**
 * @param {{ transfer: ReturnType<typeof import('../repos/recorder-transfer.js').createRecorderTransfer>,
 *   targetSnapshot: (input: { orgId: string, userId: string, now: number }) => Promise<import('../policy/can.js').PolicySnapshot|null>,
 *   targets?: ReturnType<typeof import('../repos/recorder-transfer-targets.js').createTransferTargets>|null }} deps
 *   targetSnapshot: the signed-in user's policy snapshot in the target org (the policy cache or loadSnapshot);
 *   targets: the list of places it may go (the GET route is left out without it)
 * @returns {import('./http-utils.js').Route[]}
 */
export function transferRoutes({ transfer, targetSnapshot, targets = null }) {
  if (typeof transfer?.transferRecorder !== 'function' || typeof targetSnapshot !== 'function') {
    throw new TypeError('the transfer route needs the transfer service and targetSnapshot');
  }
  if (targets !== null && typeof targets?.list !== 'function') throw new TypeError('targets needs list()');
  return [...(targets ? [targetsRoute(targets, targetSnapshot)] : []), {
    method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/transfer$/,
    access: { perm: 'recorders.manage', resource: recorderParam('id') },
    handler: answering(async ({ req, res, params, context }) => {
      const body = await readParsed(req, parseBody);
      if (!body.success) {
        return fail(res, 400, 'Choose the organisation and the site to move this recorder to.', { code: 'VALIDATION' });
      }
      if (!actsAsThemselves(context)) return refuse(res);
      const { toOrgId, toSiteId } = body.data;
      const target = await targetSnapshot({ orgId: toOrgId, userId: context.principal.userId, now: context.now });
      if (!target) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
      if (twoFactorRefused(context.principal, target)) return fail(res, 403, MFA_SETUP_REQUIRED_TEXT, { code: 'MFA_SETUP_REQUIRED' });
      const result = await transfer.transferRecorder({
        recorderId: params.id, toOrgId, toSiteId, actor: { ...actorOf(context), targetSnapshot: target },
      });
      return ok(res, result);
    }),
  }];
}

/** GET /api/nvrs/:id/transfer-targets: where this person may move the recorder. */
function targetsRoute(targets, targetSnapshot) {
  return {
    method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/transfer-targets$/,
    access: { perm: 'recorders.manage', resource: recorderParam('id') },
    handler: answering(async ({ res, params, context }) => {
      if (!actsAsThemselves(context)) return refuse(res);
      const userId = context.principal.userId;
      const snapshotOf = async (orgId) => {
        const snap = await targetSnapshot({ orgId, userId, now: context.now });
        return snap && !twoFactorRefused(context.principal, snap) ? snap : null;
      };
      return ok(res, await targets.list({ recorderId: params.id, actor: actorOf(context), snapshotOf }));
    }),
  };
}
