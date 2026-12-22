// What a guest link's visitor may ask about their own link (spec §8.5, §9.8, §13; the guest view,
// public/js/guest/guest-view.js):
//   GET /api/me/capabilities  (capability-routes.js hands guests to guestCapabilities below)
//                               -> the document for the link: mode 'guest', the link's cameras and its end;
//                                  the org's features, limits, plan and name left out
//   GET /api/guest/link       -> {kind, label, expiresAt, clip: {id, name, url}|null}; 404 to anyone but a guest
import { fail, ok } from './http-utils.js';
import { SIGNED_IN } from './access-constants.js';
import { buildCapabilities } from '../policy/capabilities.js';

const notFound = (res) => fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });

/**
 * The capability document of a guest: built from can() like everyone's, then cut to what the guest
 * view needs. A guest learns nothing about the org beyond the cameras the link reaches.
 * @param {{ principal: object, snap: import('../policy/can.js').PolicySnapshot, versions: object,
 *   policyCtx: import('../policy/can.js').PolicyContext }} context
 */
export function guestCapabilities(context) {
  const doc = buildCapabilities({ principal: context.principal, snap: context.snap, ctx: context.policyCtx, versions: context.versions });
  return Object.freeze({
    ...doc,
    org: Object.freeze({ id: doc.org.id, name: null, kind: null, plan: null, status: null }),
    features: {}, featureWhyOff: {}, limits: {}, platformPerms: [],
  });
}

/**
 * GET /api/me/capabilities for a guest: their link's org only (another ?org= is 404).
 * @param {{ res: import('node:http').ServerResponse, url: URL, context: object }} arg
 */
export function sendGuestCapabilities({ res, url, context }) {
  const asked = url.searchParams.get('org');
  if (!context.snap || !context.versions || (asked !== null && asked !== context.snap.org.id)) return notFound(res);
  return ok(res, guestCapabilities(context));
}

/**
 * @param {{ shareLinks: { describe: (principal: object) => Promise<object|null> } }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function guestRoutes({ shareLinks }) {
  const link = async ({ res, context }) => {
    if (context.principal?.kind !== 'guest') return notFound(res);
    const seen = await shareLinks.describe(context.principal);
    return seen ? ok(res, seen) : notFound(res);
  };
  return [{ method: 'GET', pattern: /^\/api\/guest\/link$/, access: SIGNED_IN, handler: link }];
}
