import { fail, ok, readJson } from './http-utils.js';
import { missingTargets, validateTours } from '../tours.js';
import { ORG } from './resolvers.js';

const NOT_SET_UP = 'Wall tours are not set up on this server.';

/**
 * Wall tours: GET reads the list, PUT replaces it as a whole. New or changed tours may only point
 * at saved views and recorders that exist.
 * @param {{ tours: Awaited<ReturnType<typeof import('../tours.js').createTourStore>>|null,
 *   views?: { list: () => readonly { id: string }[] }|null, store: { get: (id: string) => object|null } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function tourRoutes({ tours, views = null, store }) {
  return [
    {
      method: 'GET', pattern: /^\/api\/tours$/,
      access: { perm: 'views.read', resource: ORG },
      handler: async ({ res }) => (tours ? ok(res, { tours: tours.list() }) : fail(res, 503, NOT_SET_UP, { code: 'NOT_SET_UP' })),
    },
    {
      method: 'PUT', pattern: /^\/api\/tours$/,
      access: { perm: 'tours.manage', resource: ORG },
      handler: async ({ req, res }) => {
        if (!tours) return fail(res, 503, NOT_SET_UP, { code: 'NOT_SET_UP' });
        const result = validateTours(await readJson(req));
        const bad = (details) => fail(res, 400, "These tours couldn't be saved. Please check them and try again.", { code: 'VALIDATION', details });
        if (!result.ok) return bad(result.errors);
        const viewIds = new Set((views?.list() ?? []).map((v) => v.id));
        const missing = missingTargets(result.value, tours.list(), {
          hasView: (id) => viewIds.has(id), hasRecorder: (id) => Boolean(store.get(id)),
        });
        if (missing.length) return bad(missing);
        return ok(res, { tours: await tours.replace(result.value) });
      },
    },
  ];
}
