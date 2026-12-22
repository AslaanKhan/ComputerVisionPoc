import { fail, ok, readJson } from './http-utils.js';
import { missingTargets, validateTours } from '../tours.js';
import { ORG } from './resolvers.js';
import { saveList, setListEtag } from './list-precondition.js';
import { mergeTours, toursFor } from './layout-visibility.js';

const NOT_SET_UP = 'Wall tours are not set up on this server.';

/**
 * Which of the recorders that new or changed tours point at exist. Looked up before the check, so a
 * repository that answers with a promise (Postgres) works as well as one that answers at once.
 * @param {readonly import('../tours.js').Tour[]} tours
 * @param {{ get: (id: string) => unknown }} store
 * @returns {Promise<Set<string>>}
 */
async function knownRecorders(tours, store) {
  const ids = [...new Set(tours.flatMap((t) => t.steps.filter((s) => s.kind === 'recorder').map((s) => s.id)))];
  const found = await Promise.all(ids.map(async (id) => ((await store.get(id)) ? id : null)));
  return new Set(found.filter(Boolean));
}

/**
 * Wall tours: GET reads the list and its version, PUT replaces it as a whole, based on the version in
 * If-Match (list-precondition.js). New or changed tours may only point at saved views and recorders
 * that exist.
 * @param {{ tours: Awaited<ReturnType<typeof import('../tours.js').createTourStore>>|null,
 *   views?: { list: () => readonly { id: string }[] | Promise<readonly { id: string }[]> }|null,
 *   store: { get: (id: string) => unknown } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function tourRoutes({ tours, views = null, store }) {
  return [
    {
      method: 'GET', pattern: /^\/api\/tours$/,
      access: { perm: 'views.read', resource: ORG, filter: true },
      // Steps at recorders the principal can't read are left out (spec §9.3, layout-visibility.js).
      handler: async ({ res, context }) => {
        if (!tours) return fail(res, 503, NOT_SET_UP, { code: 'NOT_SET_UP' });
        const version = await tours.version();
        const items = toursFor(context, await tours.list());
        setListEtag(res, version);
        return ok(res, { tours: items, version });
      },
    },
    {
      method: 'PUT', pattern: /^\/api\/tours$/,
      access: { perm: 'tours.manage', resource: ORG },
      handler: async ({ req, res, context }) => {
        if (!tours) return fail(res, 503, NOT_SET_UP, { code: 'NOT_SET_UP' });
        const result = validateTours(await readJson(req));
        const bad = (issues) => fail(res, 400, "These tours couldn't be saved. Please check them and try again.", { code: 'VALIDATION', details: { issues } });
        if (!result.ok) return bad(result.issues);
        const viewIds = new Set(((await views?.list()) ?? []).map((v) => v.id));
        const recorders = await knownRecorders(result.value, store);
        const missing = missingTargets(result.value, await tours.list(), {
          hasView: (id) => viewIds.has(id), hasRecorder: (id) => recorders.has(id),
        });
        if (missing.length) return bad(missing);
        const merged = mergeTours(context, await tours.list(), result.value);
        if (merged.error) return fail(res, 403, merged.error, { code: 'PERMISSION_DENIED' });
        return saveList({ req, res, context, repo: tours, items: merged.value, key: 'tours', noun: 'tours' });
      },
    },
  ];
}
