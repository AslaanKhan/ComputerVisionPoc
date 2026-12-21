// Event history for one recorder: its own log (both brands) and, for a Hikvision with chosen
// cameras, the recordings it made for an event. Read only.
import { EVENT_FILTERS } from './categories.js';
import { joinStartEnd } from './pair.js';
import { readCpplusLog, toCpplusEvent } from './cpplus-log.js';
import { readHikvisionLog, toHikvisionEvent } from './hikvision-log.js';
import { searchRecordings } from '../drivers/hikvision-recordings.js';

/** Recordings are searched one camera at a time, so only for a few chosen cameras. */
export const MAX_RECORDING_CAMERAS = 4;
/** Recording types (isapi/record-search.js) as event kinds and words. */
const RECORDING_EVENTS = Object.freeze({
  motion: Object.freeze({ category: 'motion', label: 'Motion recording' }),
  alarm: Object.freeze({ category: 'alarm', label: 'Alarm recording' }),
  event: Object.freeze({ category: 'smart', label: 'Event recording' }),
  manual: Object.freeze({ category: 'other', label: 'Manual recording' }),
  other: Object.freeze({ category: 'other', label: 'Recording (other reason)' }),
});

/**
 * @typedef {{ from: number, to: number, filter: keyof typeof EVENT_FILTERS, cameraNos: number[]|null,
 *   signal?: AbortSignal }} EventQuery  cameraNos: null for every camera
 * @typedef {{ events: object[], truncated: boolean, notes: string[] }} EventResult
 */

/** Keeps the events of the filter's kinds and chosen cameras, in time order. */
function keep(events, { filter, cameraNos }) {
  const kinds = new Set(EVENT_FILTERS[filter].categories);
  const cameras = cameraNos ? new Set(cameraNos) : null;
  return events
    .filter((e) => kinds.has(e.category) && (!cameras || cameras.has(e.cameraNo)))
    .sort((a, b) => a.time - b.time);
}

/**
 * @param {{ rpc: Function }} session @param {EventQuery} query @returns {Promise<EventResult>}
 */
export async function cpplusEvents(session, query) {
  const { items, truncated } = await readCpplusLog(session, query);
  const events = joinStartEnd(items.map(toCpplusEvent).filter(Boolean).sort((a, b) => a.time - b.time));
  return { events: keep(events, query), truncated, notes: [] };
}

/** The event-typed recordings of a few cameras, as events. */
async function recordingEvents(client, { cameraNos, from, to, signal }) {
  const found = await searchRecordings(client, { cameraNos, from, to, signal });
  return found.flatMap((camera) => camera.segments
    .filter((s) => s.type !== 'continuous' && RECORDING_EVENTS[s.type])
    .map((s) => Object.freeze({
      time: s.start, end: s.end, ...RECORDING_EVENTS[s.type], cameraNo: camera.cameraNo, detail: '', source: 'recording',
    })));
}

/**
 * @param {{ postXml: Function }} client @param {EventQuery} query @returns {Promise<EventResult>}
 */
export async function hikvisionEvents(client, query) {
  const { from, to, signal, filter, cameraNos } = query;
  const log = await readHikvisionLog(client, { logTypes: EVENT_FILTERS[filter].hkLogTypes, from, to, signal });
  const events = joinStartEnd(log.items.map(toHikvisionEvent).sort((a, b) => a.time - b.time));
  const notes = [];
  const wantsRecordings = cameraNos?.length && cameraNos.length <= MAX_RECORDING_CAMERAS
    && EVENT_FILTERS[filter].categories.some((c) => ['motion', 'alarm', 'smart'].includes(c));
  if (wantsRecordings) {
    try {
      events.push(...await recordingEvents(client, { cameraNos, from, to, signal }));
    } catch (err) {
      if (signal?.aborted) throw err;
      notes.push(`Event recordings could not be searched: ${err.message}`);
    }
  } else if (!cameraNos) {
    notes.push(`Choose a camera to also list its motion and event recordings (up to ${MAX_RECORDING_CAMERAS}).`);
  }
  return { events: keep(events, query), truncated: log.truncated, notes };
}
