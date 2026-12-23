//   POST /api/local-search   recorders and cameras on this PC's own network (the desktop app's engine only)
import { fail, ok } from './http-utils.js';
import { ORG } from './resolvers.js';

/** @param {{ localSearch: ReturnType<typeof import('../local-search/index.js').createLocalSearch>|null }} deps */
export function localSearchRoutes({ localSearch }) {
  return [{
    method: 'POST', pattern: /^\/api\/local-search$/, access: { perm: 'recorders.manage', resource: ORG },
    handler: async ({ res }) => {
      if (!localSearch) return fail(res, 409, 'Searching this network is done from the desktop app.', { code: 'NOT_SUPPORTED' });
      return ok(res, await localSearch.run());
    },
  }];
}
