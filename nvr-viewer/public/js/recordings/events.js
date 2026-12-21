// Events: what a recorder logged on a day (motion, alarms, camera and disk problems, logins),
// read from the recorder's own log when asked. A Hikvision entry with a camera is a button that
// plays the recording from that moment. Part of the Recordings section (index.js).
import { el } from '../dom.js';
import { call } from './rec-api.js';
import { DAY_SECS, dayStart, formatClock, parseClock, timeOfDay } from './clock.js';

/** Kinds of event in words, for the badge on each line. */
export const CATEGORY_LABELS = Object.freeze({
  motion: 'Motion', alarm: 'Alarm', smart: 'Smart event', 'video-loss': 'Video loss', network: 'Camera or network',
  disk: 'Disk', temperature: 'Temperature', system: 'Recorder', login: 'Login', config: 'Setting change', other: 'Other',
});
/** The filters, until the server's list arrives (it says the same). */
const DEFAULT_TYPES = Object.freeze([
  { id: 'all', label: 'All events' }, { id: 'motion', label: 'Motion' }, { id: 'alarm', label: 'Alarms and smart events' },
  { id: 'problems', label: 'Camera and network problems' }, { id: 'recorder', label: 'Disk, temperature and recorder' },
  { id: 'access', label: 'Logins and setting changes' },
]);

/** "5 s", "2 min 10 s", "1 h 4 min" for an event's length. @param {number} secs */
export function durationText(secs) {
  if (!(secs >= 0)) return '';
  if (secs < 60) return `${Math.round(secs)} s`;
  if (secs < 3600) return `${Math.floor(secs / 60)} min${secs % 60 ? ` ${Math.round(secs % 60)} s` : ''}`;
  return `${Math.floor(secs / 3600)} h ${Math.floor((secs % 3600) / 60)} min`;
}

/**
 * The query string for one day's events.
 * @param {{ date: string, type: string, cameraNo: number|null }} q @returns {string|null}
 */
export function eventsQuery({ date, type, cameraNo }) {
  const start = dayStart(date);
  if (start === null) return null;
  const params = new URLSearchParams({ from: formatClock(start), to: formatClock(start + DAY_SECS - 1), type: type || 'all' });
  if (Number.isInteger(cameraNo)) params.set('camera', String(cameraNo));
  return params.toString();
}

/**
 * One line of the list. Playable when the recorder plays recordings and the event names a camera.
 * @param {{ time: string, end: string|null, category: string, label: string, cameraNo: number|null,
 *   detail: string, source: string }} event
 * @param {{ playable: boolean, cameraName: (n: number) => string, onJump: (cameraNo: number, secs: number) => void }} opts
 */
export function eventRow(event, { playable, cameraName, onJump }) {
  const start = parseClock(event.time);
  const end = event.end ? parseClock(event.end) : null;
  const when = end !== null ? `${timeOfDay(start)}–${timeOfDay(end)} (${durationText(end - start)})` : timeOfDay(start);
  const parts = [
    el('span', { className: 'rec-ev-time', text: when }),
    el('span', { className: `rec-ev-kind rec-ev-${event.category}`, text: CATEGORY_LABELS[event.category] ?? 'Other' }),
    el('span', { className: 'rec-ev-camera', text: event.cameraNo ? cameraName(event.cameraNo) : '' }),
    el('span', { className: 'rec-ev-label', text: event.label }),
    el('span', { className: 'rec-ev-detail', text: event.detail }),
  ];
  const canPlay = playable && Number.isInteger(event.cameraNo) && start !== null;
  if (!canPlay) return el('li', { className: 'rec-ev' }, parts);
  const button = el('button', {
    className: 'rec-ev rec-ev-play',
    attrs: { type: 'button', title: 'Play the recording from this moment' },
    on: { click: () => onJump(event.cameraNo, start) },
  }, parts);
  return el('li', {}, [button]);
}

/**
 * @param {{ getContext: () => { nvrId: string, date: string, cameraNo: number|null, cameras: { cameraNo: number, name?: string }[] },
 *   onJump: (cameraNo: number, secs: number) => void, request?: typeof call }} deps
 * @returns {{ element: HTMLElement, load: () => Promise<void> }}
 */
export function createEventsPanel({ getContext, onJump, request = call }) {
  const typeSelect = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Kind of event' } },
    DEFAULT_TYPES.map((t) => el('option', { text: t.label, attrs: { value: t.id } })));
  const refresh = el('button', { className: 'rec-btn', text: 'Refresh', attrs: { type: 'button' }, on: { click: () => load() } });
  const status = el('p', { className: 'rec-ev-status', attrs: { role: 'status' } });
  const list = el('ul', { className: 'rec-ev-list' });
  const element = el('section', { className: 'rec-events' }, [
    el('div', { className: 'rec-ev-filters' }, [el('label', { className: 'rec-field' }, [el('span', { text: 'Show' }), typeSelect]), refresh]),
    status, list,
  ]);
  let mine = 0;
  typeSelect.addEventListener('change', () => load());

  async function load() {
    const ticket = ++mine;
    const ctx = getContext();
    const query = eventsQuery({ date: ctx.date, type: typeSelect.value, cameraNo: ctx.cameraNo });
    list.replaceChildren();
    if (!ctx.nvrId || !query) { status.textContent = 'Choose a recorder and a day.'; return; }
    status.textContent = 'Reading the recorder\'s log…';
    try {
      const data = await request('GET', `api/nvrs/${encodeURIComponent(ctx.nvrId)}/events?${query}`);
      if (ticket !== mine) return;
      const names = new Map(ctx.cameras.map((c) => [c.cameraNo, c.name || `Camera ${c.cameraNo}`]));
      const cameraName = (n) => names.get(n) ?? `Camera ${n}`;
      list.replaceChildren(...data.events.map((e) => eventRow(e, { playable: data.playback, cameraName, onJump })));
      const notes = [
        data.events.length ? `${data.events.length} event${data.events.length === 1 ? '' : 's'}.` : 'Nothing of this kind was logged on this day.',
        data.truncated ? 'The log had more than this app reads at once; the latest entries may be missing.' : '',
        data.playback && data.events.length ? 'Click an event to play its recording.' : '',
        ...(data.notes ?? []),
      ];
      status.textContent = notes.filter(Boolean).join(' ');
    } catch (err) {
      if (ticket === mine) status.textContent = err.message;
    }
  }

  return Object.freeze({ element, load });
}
