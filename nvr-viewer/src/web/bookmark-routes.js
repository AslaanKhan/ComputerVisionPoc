// Bookmarks on recordings (src/bookmarks): list, add, change and delete. Stored on this server,
// so they survive restarts and every browser sees the same ones.
import { fail, ok, readJson, readParsed } from './http-utils.js';
import { BookmarkError } from '../bookmarks/store.js';
import {
  BOOKMARK_ID_RE, validateBookmarkPatch, validateBookmarkQuery,
} from '../bookmarks/validate.js';
import { ORG, bookmarkParam, cameraFromBody } from './resolvers.js';
import { BODY_CAMERA } from './body-camera.js';
import { filterItems } from './list-filter.js';
import { inReadScope } from './request-scope.js';

/** The signed-in user behind a request, or null (an API key, a guest, the legacy principal). */
const userOf = (context) => (context.principal?.kind === 'user' && context.principal.userId) || null;

const ID = '(?<bid>[a-f0-9]{12})';
const NO_BOOKMARKS = 'Bookmarks are not set up on this server.';
const STATUS = Object.freeze({ NOT_FOUND: 404, LIMIT: 409, VALIDATION: 400 });
const CHECK = 'Please check the bookmark.';

/**
 * @param {{ store: { get: (id: string) => object|null },
 *   bookmarks: Awaited<ReturnType<typeof import('../bookmarks/store.js').createBookmarkStore>>|null }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function bookmarkRoutes({ store, bookmarks }) {
  /** Who may change a bookmark: its author, or whoever manages every bookmark (spec §9.3). */
  const OWN_OR_MANAGE = Object.freeze({
    orPerm: 'bookmarks.manage',
    isOwner: async ({ params, context }) => {
      const me = userOf(context);
      return Boolean(me && bookmarks) && (await inReadScope(context, () => bookmarks.creatorOf(params.bid))) === me;
    },
  });
  const guarded = (handler) => async (ctx) => {
    if (!bookmarks) return fail(ctx.res, 503, NO_BOOKMARKS, { code: 'UNAVAILABLE' });
    try {
      return await handler(ctx);
    } catch (err) {
      if (err instanceof BookmarkError) return fail(ctx.res, STATUS[err.code] ?? 409, err.message, { code: err.code });
      throw err;
    }
  };

  async function list({ res, url, context }) {
    const query = validateBookmarkQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    const all = await bookmarks.list(query.value);
    return ok(res, { bookmarks: filterItems(context, 'bookmarks.read', all, (b) => ({ recorderId: b.nvrId, cameraNo: b.cameraNo })) });
  }

  async function create({ req, res }) {
    const input = await readParsed(req, BODY_CAMERA.bookmark.parse);
    if (!input.ok) return fail(res, 400, CHECK, { code: 'VALIDATION', details: { issues: input.issues } });
    if (!(await store.get(input.value.nvrId))) return fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return ok(res, await bookmarks.add(input.value), 201);
  }

  async function update({ req, res, params }) {
    const patch = validateBookmarkPatch(await readJson(req));
    if (!patch.ok) return fail(res, 400, CHECK, { code: 'VALIDATION', details: { issues: patch.issues } });
    return ok(res, await bookmarks.update(params.bid, patch.value));
  }

  async function remove({ res, params }) {
    if (!BOOKMARK_ID_RE.test(params.bid) || !(await bookmarks.remove(params.bid))) {
      return fail(res, 404, 'That bookmark does not exist.', { code: 'NOT_FOUND' });
    }
    return ok(res, { id: params.bid, deleted: true });
  }

  return [
    { method: 'GET', pattern: /^\/api\/bookmarks$/, access: { perm: 'bookmarks.read', resource: ORG, filter: true }, handler: guarded(list) },
    { method: 'POST', pattern: /^\/api\/bookmarks$/, access: { perm: 'bookmarks.write', resource: cameraFromBody(BODY_CAMERA.bookmark) }, handler: guarded(create) },
    { method: 'PUT', pattern: new RegExp(`^/api/bookmarks/${ID}$`), access: { perm: 'bookmarks.write', resource: bookmarkParam('bid', () => bookmarks), owner: OWN_OR_MANAGE }, handler: guarded(update) },
    { method: 'DELETE', pattern: new RegExp(`^/api/bookmarks/${ID}$`), access: { perm: 'bookmarks.write', resource: bookmarkParam('bid', () => bookmarks), owner: OWN_OR_MANAGE }, handler: guarded(remove) },
  ];
}
