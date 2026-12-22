// POST /api/nvrs/:id/transfer {toOrgId, toSiteId}: moves a saved recorder to a site of another org
// (src/repos/recorder-transfer.js, T7.7, the data part). The access layer checks recorders.manage on the
// recorder in the org the request acts in; the service checks the target side (recorders.manage on the
// target site, or platform staff with platform.orgs.manage), the integrator.transfer plan feature and
// limit.recorders, and answers TenancyErrors (403, 404, 409) through the envelope.
import { z } from 'zod';
import { fail, ok, readParsed } from './http-utils.js';
import { recorderParam } from './resolvers.js';
import { actorOf, answering } from './tenancy-route-kit.js';

const bodySchema = z.object({ toOrgId: z.string().uuid(), toSiteId: z.string().uuid() }).strict();
/** The body, checked once per request (readParsed shares it). */
const parseBody = (body) => bodySchema.safeParse(body);

/**
 * @param {{ transfer: ReturnType<typeof import('../repos/recorder-transfer.js').createRecorderTransfer>,
 *   targetSnapshot: (input: { orgId: string, userId: string, now: number }) => Promise<import('../policy/can.js').PolicySnapshot|null> }} deps
 *   targetSnapshot: the signed-in user's policy snapshot in the target org (the policy cache or loadSnapshot)
 * @returns {import('./http-utils.js').Route[]}
 */
export function transferRoutes({ transfer, targetSnapshot }) {
  if (typeof transfer?.transferRecorder !== 'function' || typeof targetSnapshot !== 'function') {
    throw new TypeError('the transfer route needs the transfer service and targetSnapshot');
  }
  return [{
    method: 'POST', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/transfer$/,
    access: { perm: 'recorders.manage', resource: recorderParam('id') },
    handler: answering(async ({ req, res, params, context }) => {
      const body = await readParsed(req, parseBody);
      if (!body.success) {
        return fail(res, 400, 'Choose the organisation and the site to move this recorder to.', { code: 'VALIDATION' });
      }
      // Only a signed-in person moves recorders: their own rights in the target org are judged.
      if (context?.principal?.kind !== 'user' || context.principal.support?.mode === 'impersonate' || !context.snap) {
        return fail(res, 403, 'You do not have permission to do that.', { code: 'PERMISSION_DENIED' });
      }
      const { toOrgId, toSiteId } = body.data;
      const target = await targetSnapshot({ orgId: toOrgId, userId: context.principal.userId, now: context.now });
      if (!target) return fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
      const result = await transfer.transferRecorder({
        recorderId: params.id, toOrgId, toSiteId, actor: { ...actorOf(context), targetSnapshot: target },
      });
      return ok(res, result);
    }),
  }];
}
