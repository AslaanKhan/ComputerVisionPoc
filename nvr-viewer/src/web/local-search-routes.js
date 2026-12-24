//   POST /api/local-search   { ranges?: ["192.168.3.x"] }   recorders and cameras on this PC's own network (the desktop app's engine only)
import { IsapiError } from '../isapi/client.js';
import { fail, ok, readJson } from './http-utils.js';
import { ORG } from './resolvers.js';

/** @param {{ localSearch: ReturnType<typeof import('../local-search/index.js').createLocalSearch>|null }} deps */
export function localSearchRoutes({ localSearch }) {
  return [{
    method: 'POST', pattern: /^\/api\/local-search$/, access: { perm: 'recorders.manage', resource: ORG },
    handler: async ({ req, res }) => {
      if (!localSearch) return fail(res, 409, 'Searching this network is done from the desktop app.', { code: 'NOT_SUPPORTED' });
      const ranges = (await readJson(req))?.ranges ?? [];
      if (!Array.isArray(ranges) || ranges.some((r) => typeof r !== 'string')) return fail(res, 400, 'Name the networks to search, like 192.168.3.x.', { code: 'VALIDATION' });
      try {
        return ok(res, await localSearch.run({ ranges }));
      } catch (err) {
        if (!(err instanceof IsapiError)) throw err;
        return fail(res, 400, err.message, { code: err.code });
      }
    },
  }];
}
