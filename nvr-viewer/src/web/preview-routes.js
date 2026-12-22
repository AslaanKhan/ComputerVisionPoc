import { fail, ok } from './http-utils.js';
import { maxGapMs } from '../previews/index.js';
import { ORG, cameraParam } from './resolvers.js';
import { allows, seesEverything } from './list-filter.js';

const MAX_CAMERA_NO = 256;
const MAX_RANGE_MS = 2 * 24 * 3600 * 1000;
/** A time as milliseconds since 1970: digits only, from 2000 to 2100. */
const MIN_AT = Date.UTC(2000, 0, 1);
const MAX_AT = Date.UTC(2100, 0, 1);
/**
 * The answer for a time long past never changes (no nearer picture can come), so the browser may
 * keep it; one near now may still be beaten by the next picture, so it is not kept.
 */
const PICTURE_CACHE = 'private, max-age=3600';
const RECENT_CACHE = 'no-store';

const readTime = (raw) => {
  if (!/^\d{1,15}$/.test(String(raw ?? ''))) return null;
  const n = Number(raw);
  return n >= 0 && n <= MAX_AT ? n : null;
};

/**
 * The playback window of the route's decision as moments (ms since 1970), each null when open (spec §9.3:
 * timeline pictures follow playbackFrom / playbackTo like recordings).
 * @param {{ decision?: { obligations?: { playbackFrom?: number|null, playbackTo?: number|null } } }} context
 */
const windowOf = (context) => {
  const ob = context?.decision?.obligations ?? {};
  return { from: Number.isFinite(ob.playbackFrom) ? ob.playbackFrom : null, to: Number.isFinite(ob.playbackTo) ? ob.playbackTo : null };
};
const inWindow = ({ from, to }, at) => (from === null || at >= from) && (to === null || at <= to);

/** Does the principal see pictures of this recorder: previews.view on it, or on one of its cameras? */
function seesPreviews(context, recorderId) {
  if (seesEverything(context) || allows(context, 'previews.view', recorderId)) return true;
  const tree = context.snap?.tree;
  const row = tree?.recorders.find((r) => r.publicId === recorderId);
  return Boolean(row) && tree.cameras.some((c) => c.recorderId === row.id && allows(context, 'previews.view', recorderId, c.cameraNo));
}

/** The server-wide disk use of the pictures holds every org's: told only to platform.diagnostics (and sign-in off). */
const seesDiskUse = (context) => seesEverything(context) || Boolean(context.can?.('platform.diagnostics', null)?.allow);

const readCamera = (raw) => {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO ? n : null;
};

/**
 * Timeline preview pictures: settings, the nearest picture to a time, and the times that have one.
 * @param {{ findNvr: (res: object, id: string) => object|null,
 *   previews: { store: object, scheduler: { status: () => object[] }, settings: object }|null }} deps
 * @returns {import('./http-utils.js').Route[]}
 */
export function previewRoutes({ findNvr, previews }) {
  /** Answers for the picture routes when previews are off; null when they are on. */
  const checkOn = (res) => {
    if (previews) return false;
    fail(res, 404, 'Timeline pictures are off on this server (NVR_APP_PREVIEWS=1 turns them on).', { code: 'PREVIEWS_OFF' });
    return true;
  };

  /** The recorder and camera of a picture route, or null after answering why not. */
  const target = async (res, params) => {
    if (checkOn(res)) return null;
    const cameraNo = readCamera(params.no);
    if (cameraNo === null) { fail(res, 400, 'Invalid camera number.', { code: 'VALIDATION' }); return null; }
    const nvr = await findNvr(res, params.id);
    return nvr ? { nvr, cameraNo } : null;
  };

  return [
    {
      method: 'GET', pattern: /^\/api\/previews$/,
      access: { perm: 'previews.view', resource: ORG, anyCamera: true },
      handler: async ({ res, context }) => {
        if (!previews) return ok(res, { enabled: false });
        const { settings, store, scheduler } = previews;
        return ok(res, {
          enabled: true, everySecs: settings.everySecs, keepDays: settings.keepDays, maxMb: settings.maxMb,
          maxGapMs: maxGapMs(settings.everySecs), ...(seesDiskUse(context) ? store.usage() : {}),
          recorders: scheduler.status().filter((r) => seesPreviews(context, r.id)),
        });
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/previews\/(?<no>\d{1,4})$/,
      access: { perm: 'previews.view', resource: cameraParam('id', 'no') },
      handler: async ({ res, params, url, context }) => {
        const where = await target(res, params);
        if (!where) return undefined;
        const at = readTime(url.searchParams.get('at'));
        if (at === null || at < MIN_AT) return fail(res, 400, 'Send the time as ?at=<milliseconds since 1970>.', { code: 'VALIDATION' });
        const gap = maxGapMs(previews.settings.everySecs);
        const window = windowOf(context);
        // Nothing from outside the window: neither the time asked nor the picture found near it.
        const entry = inWindow(window, at) ? previews.store.nearest(where.nvr.id, where.cameraNo, at, gap) : null;
        if (!entry || !inWindow(window, entry.at)) return fail(res, 404, 'No picture near that time.', { code: 'NO_PREVIEW' });
        const jpeg = await previews.store.read(entry).catch(() => null);
        if (!jpeg) return fail(res, 404, 'No picture near that time.', { code: 'NO_PREVIEW' });
        res.writeHead(200, {
          'Content-Type': 'image/jpeg', 'Content-Length': jpeg.length, 'Cache-Control': at + gap < Date.now() ? PICTURE_CACHE : RECENT_CACHE,
          'X-Preview-At': String(entry.at),
        });
        res.end(jpeg);
        return undefined;
      },
    },
    {
      method: 'GET', pattern: /^\/api\/nvrs\/(?<id>[a-f0-9]{8})\/previews\/(?<no>\d{1,4})\/times$/,
      access: { perm: 'previews.view', resource: cameraParam('id', 'no') },
      handler: async ({ res, params, url, context }) => {
        const where = await target(res, params);
        if (!where) return undefined;
        const from = readTime(url.searchParams.get('from'));
        const to = readTime(url.searchParams.get('to'));
        if (from === null || to === null || to < from || to - from > MAX_RANGE_MS) {
          return fail(res, 400, 'Send ?from= and ?to= (milliseconds since 1970), at most two days apart.', { code: 'VALIDATION' });
        }
        const window = windowOf(context);
        const first = window.from === null ? from : Math.max(from, window.from);
        const last = window.to === null ? to : Math.min(to, window.to);
        return ok(res, { times: last < first ? [] : previews.store.times(where.nvr.id, where.cameraNo, first, last) });
      },
    },
  ];
}
