// Event history: what a recorder logged (motion, alarms, camera and disk problems, logins), read
// from the recorder's own log when the page asks. Nothing is subscribed to and nothing changes.
import { fail, ok } from './http-utils.js';
import { formatClock } from '../recordings/clock.js';
import { validateEventsQuery } from '../events/validate.js';
import { createEventCache } from '../events/event-cache.js';
import { recorderParam } from './resolvers.js';
import { allowsItem, cameraObligations, playbackWindowOf, seesEverything } from './list-filter.js';

const ID = '(?<id>[a-f0-9]{8})';

/** An AbortSignal that fires when the browser goes away before the answer. */
function abortOnDisconnect(res) {
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });
  return controller.signal;
}

const toPublicEvent = (e) => ({
  time: formatClock(e.time), end: e.end === null || e.end === undefined ? null : formatClock(e.end),
  category: e.category, label: e.label, cameraNo: e.cameraNo, detail: e.detail, source: e.source,
});

const OPEN = Object.freeze({ from: null, to: null });

/**
 * The windows of the event log the principal may read on one recorder (spec §9.3): an entry with a camera needs
 * events.view and playback.view there and falls inside that camera's playback window; one without a camera (disk,
 * login, the recorder itself) needs events.view on the recorder, inside its window. `outer` spans them all, to
 * clamp what the recorder is asked; null when nothing at all may be read.
 * @param {import('./context.js').RequestContext} context @param {string} recorderId
 */
export function eventWindows(context, recorderId) {
  if (seesEverything(context)) return { of: () => OPEN, outer: OPEN };
  const cache = new Map();
  const of = (cameraNo) => {
    const key = Number.isInteger(cameraNo) && cameraNo > 0 ? cameraNo : 0;
    if (!cache.has(key)) {
      const ob = key ? allowsItem(context, 'events.view', recorderId, key) && cameraObligations(context, 'playback.view', recorderId, key)
        : cameraObligations(context, 'events.view', recorderId, null);
      cache.set(key, ob ? playbackWindowOf(context, recorderId, ob) : null);
    }
    return cache.get(key);
  };
  const tree = context.snap?.tree;
  const row = tree?.recorders.find((r) => r.publicId === recorderId);
  const cameraNos = row ? tree.cameras.filter((c) => c.recorderId === row.id).map((c) => c.cameraNo) : [];
  const windows = [of(0), ...cameraNos.map(of)].filter(Boolean);
  if (!windows.length) return { of, outer: null };
  const edge = (key, pick) => (windows.some((w) => w[key] === null) ? null : pick(...windows.map((w) => w[key])));
  return { of, outer: { from: edge('from', Math.min), to: edge('to', Math.max) } };
}

const inside = (w, time) => Boolean(w) && (w.from === null || time >= w.from) && (w.to === null || time <= w.to);

/**
 * The search as asked, cut to the outer window; null when none of it is inside.
 * @param {{ from: number, to: number }} query @param {{ from: number|null, to: number|null }|null} outer
 */
function clampQuery(query, outer) {
  if (!outer) return null;
  const from = outer.from === null ? query.from : Math.max(query.from, outer.from);
  const to = outer.to === null ? query.to : Math.min(query.to, outer.to);
  return to > from ? Object.freeze({ ...query, from, to }) : null;
}

/**
 * @param {{ findNvr: (res: object, id: string) => object|null, service: object,
 *   sendIsapiError: (res: object, err: unknown) => void, cache?: ReturnType<typeof createEventCache> }} deps
 *   cache: recent answers, shared by the events list and the timeline's event marks
 * @returns {import('./http-utils.js').Route[]}
 */
export function eventRoutes({ findNvr, service, sendIsapiError, cache = createEventCache() }) {
  async function search({ res, params, url, context }) {
    const nvr = await findNvr(res, params.id);
    if (!nvr) return undefined;
    const query = validateEventsQuery(url.searchParams);
    if (query.error) return fail(res, 400, query.error, { code: 'VALIDATION' });
    const windows = eventWindows(context, nvr.id);
    const asked = clampQuery(query.value, windows.outer);
    try {
      const signal = abortOnDisconnect(res);
      const { value: found, cached } = asked
        ? await cache.get(nvr, asked, () => service.searchEvents(nvr, { ...asked, signal }))
        : { value: { truncated: false, notes: [], events: [] }, cached: false };
      const support = await service.recordingSupport(nvr).catch(() => ({ playback: false }));
      const shown = asked ?? query.value;
      return ok(res, {
        from: formatClock(shown.from),
        to: formatClock(shown.to),
        type: query.value.filter,
        playback: Boolean(support.playback),
        truncated: found.truncated,
        cached,
        notes: found.notes,
        // Only the entries this principal may see, each inside its own camera's (or the recorder's) window (§9.3).
        events: found.events.filter((e) => inside(windows.of(e.cameraNo), e.time)).map(toPublicEvent),
      });
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/events$`), access: { perm: 'events.view', resource: recorderParam('id'), filter: true }, handler: search },
  ];
}
