// Marks above the day bar: the recorder's own events (event-marks.js) and the bookmarks of the
// camera (bookmarks.js). Each mark is a button that plays from there. Events of one kind close
// together are drawn as one mark with a count, so a busy day stays readable and quick to tab through.
import { el } from '../dom.js';
import { DAY_SECS, timeOfDay } from './clock.js';
import { CATEGORY_LABELS } from './events.js';

/** Events of one kind this close (in % of the day, ~6 minutes) are one mark. */
export const MERGE_PCT = 0.4;
/** A range gets at least this width on the strip. */
const MIN_WIDTH_PCT = 0.3;
const MAX_MARKS = 240;
const NOTE_PREVIEW_CHARS = 80;

const pct = (secs, dayStart) => Math.min(Math.max(((secs - dayStart) / DAY_SECS) * 100, 0), 100);

/**
 * Event marks for a day: one per kind and nearby group, earliest first.
 * @param {{ start: number, end: number|null, category: string, label: string }[]} events  clock seconds
 * @param {number} dayStart
 * @returns {{ start: number, end: number|null, category: string, label: string, count: number, left: number, width: number }[]}
 */
export function layoutEventMarks(events, dayStart) {
  const inDay = events
    .filter((e) => e.start < dayStart + DAY_SECS && (e.end ?? e.start) >= dayStart)
    .sort((a, b) => a.start - b.start);
  const lastOfKind = new Map();
  const marks = [];
  for (const e of inDay) {
    const left = pct(e.start, dayStart);
    const right = pct(e.end ?? e.start, dayStart);
    const open = lastOfKind.get(e.category);
    if (open && left - (open.left + open.width) <= MERGE_PCT) {
      open.count += 1;
      open.end = Math.max(open.end ?? open.start, e.end ?? e.start);
      open.width = Math.max(open.width, right - open.left);
      continue;
    }
    const mark = { start: Math.max(e.start, dayStart), end: e.end, category: e.category, label: e.label, count: 1, left, width: right - left };
    marks.push(mark);
    lastOfKind.set(e.category, mark);
  }
  return marks.slice(0, MAX_MARKS).map((m) => Object.freeze({ ...m, width: Math.max(m.width, MIN_WIDTH_PCT) }));
}

/** "Motion at 10:15:02 (4 events until 10:19:40)" for a mark. */
export function eventMarkText(mark) {
  const kind = CATEGORY_LABELS[mark.category] ?? 'Event';
  const until = mark.end && mark.end > mark.start ? ` until ${timeOfDay(mark.end)}` : '';
  const what = mark.count > 1 ? ` (${mark.count} events${until})` : mark.label && mark.label !== kind ? ` (${mark.label}${until ? `,${until}` : ''})` : until ? ` (${until.trim()})` : '';
  return `${kind} at ${timeOfDay(mark.start)}${what}`;
}

/** "Bookmark 10:15:00–10:20:00: Van at the gate" for a bookmark. */
export function bookmarkMarkText(b, startSecs, endSecs) {
  const when = endSecs ? `${timeOfDay(startSecs)}–${timeOfDay(endSecs)}` : timeOfDay(startSecs);
  const note = String(b.note ?? '').replace(/\s+/g, ' ').trim();
  const cut = note.length > NOTE_PREVIEW_CHARS ? `${note.slice(0, NOTE_PREVIEW_CHARS - 1)}…` : note;
  return `Bookmark ${when}${cut ? `: ${cut}` : ''}`;
}

/**
 * @param {{ onSeek: (secs: number, kind: 'event'|'bookmark') => void, parseClock: (t: string) => number|null }} deps
 */
export function createMarks({ onSeek, parseClock }) {
  const events = el('div', { className: 'rec-marks-lane rec-marks-events' });
  const bookmarks = el('div', { className: 'rec-marks-lane rec-marks-bookmarks' });
  const element = el('div', { className: 'rec-marks', attrs: { role: 'group', 'aria-label': 'Events and bookmarks of the day' } }, [bookmarks, events]);
  let dayStart = 0;

  const button = (className, left, width, text, secs, kind) => el('button', {
    className,
    attrs: { type: 'button', style: `left:${left}%;${width ? `width:${width}%` : ''}`, title: `${text}. Click to play from here.`, 'aria-label': `${text}. Play from here` },
    on: { click: () => onSeek(secs, kind) },
  });

  return Object.freeze({
    element,
    /** @param {number} start clock seconds of the day's 00:00 */
    setDay(start) { dayStart = start; events.replaceChildren(); bookmarks.replaceChildren(); },
    /** @param {Parameters<typeof layoutEventMarks>[0]} list */
    setEvents(list) {
      events.replaceChildren(...layoutEventMarks(list, dayStart).map((m) => button(
        `rec-mark rec-mark-${m.category}`, m.left, m.width, eventMarkText(m), m.start, 'event',
      )));
    },
    /** @param {{ start: string, end: string|null, note: string }[]} list */
    setBookmarks(list) {
      bookmarks.replaceChildren(...list.map((b) => {
        const start = parseClock(b.start);
        const end = b.end ? parseClock(b.end) : null;
        if (start === null || start >= dayStart + DAY_SECS || (end ?? start) < dayStart) return null;
        const left = pct(Math.max(start, dayStart), dayStart);
        const width = end ? Math.max(pct(end, dayStart) - left, MIN_WIDTH_PCT) : 0;
        return button(`rec-mark rec-mark-bookmark${end ? ' rec-mark-range' : ''}`, left, width, bookmarkMarkText(b, start, end), Math.max(start, dayStart), 'bookmark');
      }).filter(Boolean));
    },
    clear() { events.replaceChildren(); bookmarks.replaceChildren(); },
  });
}
