// "Other angles": which cameras of a recorder see the same place (src/camera-angles.js).
import { fail, ok, readJson } from './http-utils.js';
import { validateAngles } from '../camera-angles.js';
import { recorderParam } from './resolvers.js';
import { allows } from './list-filter.js';

const PATTERN = /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/angles$/;

/**
 * GET: the pairs whose two cameras the viewer may play. PUT { pairs }: all of those anew, by who manages the recorder.
 * @param {{ findNvr: (res: object, id: string) => Promise<object|null>,
 *   angles: { get: (id: string) => Promise<readonly import('../camera-angles.js').AnglePair[]>,
 *     set: (id: string, pairs: readonly import('../camera-angles.js').AnglePair[]) => Promise<void> }|null }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function angleRoutes({ findNvr, angles }) {
  const maySee = (context, nvrId) => (pair) => pair.every((n) => allows(context, 'playback.view', nvrId, n));
  return [
    {
      method: 'GET', pattern: PATTERN, access: { perm: 'playback.view', resource: recorderParam('id'), filter: true },
      handler: async ({ res, params, context }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return undefined;
        const pairs = angles ? await angles.get(nvr.id) : [];
        return ok(res, { pairs: pairs.filter(maySee(context, nvr.id)) });
      },
    },
    {
      method: 'PUT', pattern: PATTERN, access: { perm: 'recorders.manage', resource: recorderParam('id') },
      handler: async ({ req, res, params, context }) => {
        const nvr = await findNvr(res, params.id);
        if (!nvr) return undefined;
        if (!angles) return fail(res, 503, 'Other angles are not set up on this server.', { code: 'NOT_SET_UP' });
        const body = validateAngles((await readJson(req))?.pairs);
        if (body.error) return fail(res, 400, body.error, { code: 'VALIDATION' });
        // Pairs of cameras this person may not play were not in the list they changed: those stay.
        const sees = maySee(context, nvr.id);
        const unseen = (await angles.get(nvr.id)).filter((pair) => !sees(pair));
        const all = validateAngles([...body.value, ...unseen]);
        if (all.error) return fail(res, 400, all.error, { code: 'VALIDATION' });
        await angles.set(nvr.id, all.value);
        return ok(res, { pairs: all.value.filter(sees) });
      },
    },
  ];
}
