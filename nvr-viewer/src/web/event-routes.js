// Event history: what a recorder logged (motion, alarms, camera and disk problems, logins), read
// from the recorder's own log when the page asks. Nothing is subscribed to and nothing changes.
import { fail, ok } from './http-utils.js';
import { formatClock } from '../recordings/clock.js';
import { validateEventsQuery } from '../events/validate.js';
import { createEventCache } from '../events/event-cache.js';
import { recorderParam } from './resolvers.js';
import { allowsItem } from './list-filter.js';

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
    try {
      const signal = abortOnDisconnect(res);
      const { value: found, cached } = await cache.get(nvr, query.value, () => service.searchEvents(nvr, { ...query.value, signal }));
      const support = await service.recordingSupport(nvr).catch(() => ({ playback: false }));
      return ok(res, {
        from: formatClock(query.value.from),
        to: formatClock(query.value.to),
        type: query.value.filter,
        playback: Boolean(support.playback),
        truncated: found.truncated,
        cached,
        notes: found.notes,
        // Only the events of cameras (or, without a camera, the recorder) this principal may see (§9.3).
        events: found.events.filter((e) => allowsItem(context, 'events.view', nvr.id, e.cameraNo)).map(toPublicEvent),
      });
    } catch (err) {
      return sendIsapiError(res, err);
    }
  }

  return [
    { method: 'GET', pattern: new RegExp(`^/api/nvrs/${ID}/events$`), access: { perm: 'events.view', resource: recorderParam('id'), filter: true }, handler: search },
  ];
}
