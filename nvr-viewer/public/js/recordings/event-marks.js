// The recorder's own events (motion, line crossing, video loss…) for one camera and day, as marks
// on the timeline. They come from the same request as the Events list (GET …/events), once per
// camera and day: the answer is kept here a while, and the server keeps it too, so moving
// between days and tabs asks the recorder nothing new. The kind filter works on what was read.
import { call } from './rec-api.js';
import { eventsQuery } from './events.js';
import { parseClock, today as localToday } from './clock.js';

/** What the timeline can show, as kinds of event (the same groups as src/events/categories.js). */
export const MARK_FILTERS = Object.freeze([
  Object.freeze({ id: 'all', label: 'All events', categories: Object.freeze(['motion', 'alarm', 'smart', 'video-loss', 'network', 'disk', 'temperature', 'system', 'other']) }),
  Object.freeze({ id: 'motion', label: 'Motion', categories: Object.freeze(['motion']) }),
  Object.freeze({ id: 'alarm', label: 'Alarms and smart events', categories: Object.freeze(['alarm', 'smart']) }),
  Object.freeze({ id: 'problems', label: 'Video loss and camera problems', categories: Object.freeze(['video-loss', 'network']) }),
  Object.freeze({ id: 'recorder', label: 'Disk, temperature and recorder', categories: Object.freeze(['disk', 'temperature', 'system']) }),
  Object.freeze({ id: 'none', label: 'No events', categories: Object.freeze([]) }),
]);
/** A day that is over: its events are kept this long; today's for a minute (it still grows). */
const PAST_KEEP_MS = 10 * 60_000;
const TODAY_KEEP_MS = 60_000;
const MAX_KEPT = 60;

/**
 * The events of the kinds a filter shows, with their times in clock seconds.
 * @param {{ time: string, end: string|null, category: string }[]} events @param {string} filterId
 * @returns {{ start: number, end: number|null, category: string, label: string }[]}
 */
export function filterEvents(events, filterId) {
  const kinds = new Set(MARK_FILTERS.find((f) => f.id === filterId)?.categories ?? []);
  return events
    .filter((e) => kinds.has(e.category))
    .map((e) => ({ start: parseClock(e.time), end: e.end ? parseClock(e.end) : null, category: e.category, label: e.label || '' }))
    .filter((e) => e.start !== null);
}

/**
 * @param {{ request?: typeof call, now?: () => number, today?: () => string }} [deps]
 * @returns {{ load: (q: { nvrId: string, cameraNo: number, date: string }) => Promise<{ events: object[], notes: string[], truncated: boolean }> }}
 */
export function createEventMarkSource({ request = call, now = Date.now, today = () => localToday() } = {}) {
  const kept = new Map();
  const asking = new Map(); // one request per camera and day, even when asked twice at once

  function load({ nvrId, cameraNo, date }) {
    const key = `${nvrId}|${cameraNo}|${date}`;
    const hit = kept.get(key);
    if (hit && hit.until > now()) return Promise.resolve(hit.value);
    if (!asking.has(key)) asking.set(key, read(key, { nvrId, cameraNo, date }).finally(() => asking.delete(key)));
    return asking.get(key);
  }

  async function read(key, { nvrId, cameraNo, date }) {
    const query = eventsQuery({ date, type: 'all', cameraNo });
    if (!query) return { events: [], notes: [], truncated: false };
    const data = await request('GET', `api/nvrs/${encodeURIComponent(nvrId)}/events?${query}`);
    const value = Object.freeze({ events: data.events ?? [], notes: data.notes ?? [], truncated: Boolean(data.truncated) });
    kept.delete(key);
    kept.set(key, { value, until: now() + (date < today() ? PAST_KEEP_MS : TODAY_KEEP_MS) });
    while (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value);
    return value;
  }

  return Object.freeze({ load });
}
