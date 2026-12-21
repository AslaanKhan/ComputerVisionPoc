// Checks what the browser asks of the events route.
import { parseClock } from '../recordings/clock.js';
import { MAX_SEARCH_SECS, parseCameraList } from '../recordings/validate.js';
import { isEventFilter } from './categories.js';

/**
 * GET /events?from=&to=[&type=][&camera=] (times "YYYY-MM-DDTHH:MM:SS" on the recorder's clock;
 * type one of EVENT_FILTERS, default "all"; camera one or more numbers, default every camera).
 * @param {URLSearchParams} params
 * @returns {{ value?: { from: number, to: number, filter: string, cameraNos: number[]|null }, error?: string }}
 */
export function validateEventsQuery(params) {
  const from = parseClock(params.get('from'));
  const to = parseClock(params.get('to'));
  if (from === null || to === null) return { error: 'from and to must be times like 2026-12-21T00:00:00.' };
  if (to <= from) return { error: 'to must be after from.' };
  if (to - from > MAX_SEARCH_SECS) return { error: 'Look at one day at a time.' };
  const filter = params.get('type') || 'all';
  if (!isEventFilter(filter)) return { error: 'type is not a known kind of event.' };
  let cameraNos = null;
  if (params.get('camera')) {
    const cameras = parseCameraList(params.get('camera'));
    if (cameras.error) return { error: cameras.error };
    cameraNos = cameras.value;
  }
  return { value: Object.freeze({ from, to, filter, cameraNos }) };
}
