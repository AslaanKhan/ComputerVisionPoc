// Moving a recorder to another site of its org (spec §12.2, §12.9; site-routes.js leaves this route to the
// recorder's own routes):
//   PUT /api/nvrs/:id/site {siteId} -> {id, uuid, siteId}    recorders.manage on the recorder here; the
//       service (src/tenancy/sites.js moveRecorder) checks recorders.manage on both sites and audits it.
//   404 NOT_FOUND for a recorder not in the org, 400 VALIDATION (details.issues) for a bad body or site id.
// Postgres mode only: it is mounted with the org services (sites need the database).
import { ok, fail } from './http-utils.js';
import { actorOf, answering } from './tenancy-route-kit.js';
import { objectBody } from './org-route-kit.js';
import { recorderParam } from './resolvers.js';
import { recorderIds } from './list-filter.js';

const SITE_PATH = /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/site$/;

/**
 * @param {{ sites: { moveRecorder: (actor: object, recorderId: string, toSiteId: string) => Promise<{ id: string, siteId: string }> } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function recorderSiteRoutes({ sites }) {
  const move = answering(async ({ req, res, params, context }) => {
    const { uuid, siteId } = recorderIds(context, params.id);
    // Only a recorder of the org's tree has a uuid that is not its public id.
    if (siteId === null) return fail(res, 404, 'That recorder does not exist.', { code: 'NOT_FOUND' });
    const body = await objectBody(req, res);
    if (!body) return undefined;
    const moved = await sites.moveRecorder(actorOf(context), uuid, body.siteId);
    return ok(res, { id: params.id, uuid, siteId: moved.siteId });
  });

  return [
    { method: 'PUT', pattern: SITE_PATH, access: { perm: 'recorders.manage', resource: recorderParam('id') }, handler: move },
  ];
}
