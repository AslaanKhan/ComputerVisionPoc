// What the full-screen timeline knows about each day of the camera on screen: its recorded spans,
// the recorder's events and the bookmarks. Days are read when the strip first shows them, one
// request each, and kept while the same camera is on screen.
import { layoutSpans } from './timeline.js';
import { DAY_SECS, dayStart, today as localToday } from './clock.js';

/** A day that could not be read is asked again after this. */
const RETRY_MS = 30_000;
/** Today still grows: read again after this. */
const TODAY_KEEP_MS = 60_000;
const NOTHING = Object.freeze({ spans: Object.freeze([]), events: Object.freeze([]), bookmarks: Object.freeze([]) });

/**
 * @typedef {{ start: number, end: number, type: string }} Span
 * @typedef {{ start: number, end: number|null, category?: string }} Mark
 * @typedef {{ spans: readonly Span[], events: readonly Mark[], bookmarks: readonly Mark[] }} DayData
 */

/**
 * @param {{ readSegments: (date: string) => Promise<{ start: string, end: string, type: string }[]>,
 *   readEvents: (date: string) => Promise<Mark[]>, readBookmarks: (date: string) => Promise<Mark[]>,
 *   onChange: () => void, now?: () => number, today?: () => string }} deps
 */
export function createDaySource({ readSegments, readEvents, readBookmarks, onChange, now = Date.now, today = () => localToday() }) {
  /** date -> { data: DayData, until: number } */
  let days = new Map();
  let ticket = 0;

  const patch = (mine, date, fields, until) => {
    if (mine !== ticket) return;
    const entry = days.get(date);
    if (!entry) return;
    days.set(date, { data: Object.freeze({ ...entry.data, ...fields }), until: until ?? entry.until });
    onChange();
  };

  function read(date) {
    const mine = ticket;
    days.set(date, { data: days.get(date)?.data ?? NOTHING, until: date === today() ? now() + TODAY_KEEP_MS : Infinity });
    const start = dayStart(date);
    readSegments(date).then(
      (segments) => patch(mine, date, { spans: layoutSpans(segments, start) }),
      () => patch(mine, date, {}, now() + RETRY_MS),
    );
    // Marks are extras: a recorder that does not give its log still shows its recordings.
    readEvents(date).then((events) => patch(mine, date, { events }), () => undefined);
    readBookmarks(date).then((bookmarks) => patch(mine, date, { bookmarks }), () => undefined);
  }

  return Object.freeze({
    /** Reads the days that are not known yet; future days are left out. @param {string[]} dates */
    want(dates) {
      dates.filter((d) => d <= today() && (days.get(d)?.until ?? 0) <= now()).forEach(read);
    },
    /** @param {string} date @returns {DayData} */
    day: (date) => days.get(date)?.data ?? NOTHING,
    /** Everything known around a moment (its day and the days beside it). @param {number} secs */
    around(secs) {
      const start = Math.floor(secs / DAY_SECS) * DAY_SECS;
      const known = [...days.entries()].filter(([d]) => Math.abs(dayStart(d) - start) <= DAY_SECS).map(([, e]) => e.data);
      return { spans: known.flatMap((d) => d.spans), events: known.flatMap((d) => d.events), bookmarks: known.flatMap((d) => d.bookmarks) };
    },
    /** A bookmark was added or changed: that day's are read again. @param {string} date */
    refreshBookmarks(date) {
      const mine = ticket;
      if (days.has(date)) readBookmarks(date).then((bookmarks) => patch(mine, date, { bookmarks }), () => undefined);
    },
    /** Another camera or recorder: nothing known is about it. */
    clear() { ticket += 1; days = new Map(); },
  });
}
