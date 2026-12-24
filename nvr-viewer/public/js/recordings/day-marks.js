// What sits with the day bar of one camera: the marks strip above it (the recorder's events and
// the camera's bookmarks, marks.js), and under it a row with the kind of event to show and
// "Bookmark this moment". Loaded after the day's recordings, for the day on screen only.
import { el } from '../dom.js';
import { bookmarkApi } from './bookmark-api.js';
import { createBookmarkForm } from './bookmark-form.js';
import { createEventMarkSource, filterEvents, MARK_FILTERS } from './event-marks.js';
import { createMarks } from './marks.js';
import { DAY_SECS, formatClock, parseClock, timeOfDay } from './clock.js';

/** The words under the bar for what the marks show. */
export function marksSummary({ shown, filterId, failed, notes = [], truncated = false }) {
  if (failed) return `The recorder's events could not be read: ${failed}`;
  if (filterId === 'none') return 'Events are hidden. Choose a kind to show them on the bar.';
  const count = shown ? `${shown} event${shown === 1 ? '' : 's'} on the bar. Click one to play from there.` : 'No events of this kind on this day.';
  return [count, truncated ? 'The log had more than this app reads at once; some may be missing.' : '', ...notes].filter(Boolean).join(' ');
}

/**
 * @param {{ getContext: () => { nvrId: string, cameraNo: number|string|null, date: string, dayStart: number|null, position: number|null },
 *   onSeek: (secs: number, kind: 'event'|'bookmark') => void, onChanged?: () => void,
 *   events?: ReturnType<typeof createEventMarkSource>, api?: typeof bookmarkApi }} deps
 */
export function createDayMarks({ getContext, onSeek, onChanged = () => undefined, events = createEventMarkSource(), api = bookmarkApi }) {
  const marks = createMarks({ onSeek, parseClock });
  const filter = el('select', { className: 'rec-select', attrs: { 'aria-label': 'Events to show on the bar' } },
    MARK_FILTERS.map((f) => el('option', { text: f.label, attrs: { value: f.id } })));
  filter.value = 'all';
  const status = el('span', { className: 'rec-marks-status', attrs: { role: 'status' } });
  const addButton = el('button', { className: 'rec-btn', text: 'Bookmark this moment', attrs: { type: 'button', 'data-perm': 'bookmarks.write', 'data-cap': 'recordings.bookmarks' }, on: { click: () => openForm() } });
  const form = createBookmarkForm({ submitLabel: 'Save bookmark', onSubmit: (v) => addBookmark(v) });
  const toolbar = el('div', { className: 'rec-marks-bar' }, [
    el('label', { className: 'rec-field rec-field-inline' }, [el('span', { text: 'Events on the bar' }), filter]), addButton, status,
  ]);
  const panel = el('div', { className: 'rec-marks-panel' }, [toolbar, form.element]);
  let read = null; // { events, notes, truncated } of the day on screen, or { failed }
  let ticket = 0;

  function drawEvents() {
    if (!read) return;
    const shown = read.failed ? [] : filterEvents(read.events, filter.value);
    marks.setEvents(shown);
    status.textContent = marksSummary({ shown: shown.length, filterId: filter.value, failed: read.failed, notes: read.notes, truncated: read.truncated });
  }
  filter.addEventListener('change', drawEvents);

  async function loadBookmarks(ctx, mine) {
    const list = await api.list({ nvrId: ctx.nvrId, cameraNo: ctx.cameraNo, from: formatClock(ctx.dayStart), to: formatClock(ctx.dayStart + DAY_SECS - 1) })
      .catch(() => ({ bookmarks: [] }));
    if (mine === ticket) marks.setBookmarks(Array.isArray(list?.bookmarks) ? list.bookmarks : []);
  }

  async function loadEvents(ctx, mine) {
    try {
      const found = await events.load({ nvrId: ctx.nvrId, cameraNo: ctx.cameraNo, date: ctx.date });
      if (mine === ticket) read = found;
    } catch (err) {
      if (mine === ticket) read = { failed: err.message };
    }
    if (mine === ticket) drawEvents();
  }

  /** Loads the marks of the camera and day on screen. */
  async function load() {
    const mine = ++ticket;
    const ctx = getContext();
    read = null;
    marks.setDay(ctx.dayStart ?? 0);
    form.close();
    const single = typeof ctx.cameraNo === 'number' && ctx.dayStart !== null && Boolean(ctx.nvrId);
    panel.hidden = !single;
    marks.element.hidden = !single;
    if (!single) return;
    status.textContent = filter.value === 'none' ? marksSummary({ filterId: 'none' }) : "Reading the recorder's events…";
    await Promise.all([loadBookmarks(ctx, mine), filter.value === 'none' ? Promise.resolve() : loadEvents(ctx, mine)]);
  }

  function openForm() {
    const ctx = getContext();
    const at = ctx.position !== null && ctx.position >= ctx.dayStart && ctx.position < ctx.dayStart + DAY_SECS ? ctx.position : null;
    form.open({ date: ctx.date, from: at === null ? '' : timeOfDay(at) });
  }

  async function addBookmark(v) {
    const ctx = getContext();
    await api.create({ nvrId: ctx.nvrId, cameraNo: ctx.cameraNo, ...v });
    status.textContent = `Bookmark saved at ${v.start.slice(11)}.`;
    onChanged();
    await loadBookmarks(ctx, ticket);
  }

  // The filter "No events" means none are read either: switching to a kind reads them then.
  filter.addEventListener('change', () => { if (!read && filter.value !== 'none') load(); });

  return Object.freeze({
    /** The marks strip (above the bar) and the row with the filter and the bookmark form (under it). */
    strip: marks.element,
    panel,
    load,
    /** Bookmarks a moment of the camera on screen, without the form. @param {number} secs */
    addAt: (secs) => addBookmark({ start: formatClock(secs), end: null, note: '' }),
    /** Redraws the bookmarks only (one was added, changed or deleted elsewhere). */
    refreshBookmarks: () => { const ctx = getContext(); if (typeof ctx.cameraNo === 'number' && ctx.dayStart !== null) loadBookmarks(ctx, ticket); },
    clear() { ticket += 1; read = null; marks.clear(); form.close(); },
  });
}
