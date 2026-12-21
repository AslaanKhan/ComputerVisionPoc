// A month calendar for the Recordings page: the days one camera has recordings on are marked,
// today is ringed, and a day click loads that day. Arrow keys move between days, Page Up/Down
// between months, Home/End to the start/end of the week; Enter or Space picks.
//   createMonthCalendar({ load: (month) => Promise<{ days, source }>, onPick: (date) => void })
import { el } from '../dom.js';
import { today as todayOnThisComputer } from './clock.js';

const WEEKDAYS = Object.freeze([['Mo', 'Monday'], ['Tu', 'Tuesday'], ['We', 'Wednesday'], ['Th', 'Thursday'], ['Fr', 'Friday'], ['Sa', 'Saturday'], ['Su', 'Sunday']]);
const MONTH_RE = /^(\d{4})-(\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (n) => String(n).padStart(2, '0');
const DAY_MS = 86400_000;

/** "YYYY-MM" of a date "YYYY-MM-DD". @param {string} date */
export const monthOf = (date) => String(date).slice(0, 7);

/** The month `delta` months from "YYYY-MM". @param {string} month @param {number} delta @returns {string} */
export function shiftMonth(month, delta) {
  const m = MONTH_RE.exec(month);
  if (!m) return month;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

/** Days in "YYYY-MM". */
export function daysInMonth(month) {
  const m = MONTH_RE.exec(month);
  return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]), 0)).getUTCDate() : 0;
}

/**
 * The weeks of a month, Monday first: each week is 7 day numbers, null outside the month.
 * @param {string} month "YYYY-MM" @returns {(number|null)[][]}
 */
export function monthGrid(month) {
  const m = MONTH_RE.exec(month);
  if (!m) return [];
  const lead = (new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).getUTCDay() + 6) % 7;
  const cells = [...Array(lead).fill(null), ...Array.from({ length: daysInMonth(month) }, (_, i) => i + 1)];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
}

const dateMs = (date) => {
  const m = DATE_RE.exec(date);
  return m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
};
const fromMs = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Where a key moves the focused day; null for keys the calendar does not use.
 * @param {string} date "YYYY-MM-DD" @param {string} key  KeyboardEvent.key
 * @returns {string|null}
 */
export function moveDate(date, key) {
  const ms = dateMs(date);
  if (ms === null) return null;
  const weekday = (new Date(ms).getUTCDay() + 6) % 7;
  const byDays = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7, Home: -weekday, End: 6 - weekday };
  if (key in byDays) return fromMs(ms + byDays[key] * DAY_MS);
  if (key !== 'PageUp' && key !== 'PageDown') return null;
  const month = shiftMonth(monthOf(date), key === 'PageUp' ? -1 : 1);
  return `${month}-${pad(Math.min(Number(date.slice(8)), daysInMonth(month)))}`;
}

/** "December 2026" in the browser's language. @param {string} month */
export const monthTitle = (month) => {
  const m = MONTH_RE.exec(month);
  if (!m) return '';
  return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)).toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
};

/**
 * What a screen reader says for a day button.
 * @param {string} date @param {{ has: boolean|null, isToday: boolean }} facts  has: null while unknown
 */
export function dayLabel(date, { has, isToday }) {
  const ms = dateMs(date);
  const name = ms === null ? date : new Date(ms).toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
  const parts = [name];
  if (isToday) parts.push('today');
  if (has === true) parts.push('has recordings');
  if (has === false) parts.push('no recordings');
  return parts.join(', ');
}

/** The line under the calendar once a month is in. @param {{ days: number[], source?: string }} answer */
export function summaryText({ days, source }) {
  const count = days.length;
  const text = count ? `Recordings on ${count} day${count === 1 ? '' : 's'} this month.` : 'Nothing was recorded this month.';
  return source === 'fallback' ? `${text} (Checked day by day.)` : text;
}

/**
 * @param {{ load: (month: string) => Promise<{ days: number[], source?: string }>, onPick: (date: string) => void,
 *   today?: () => string }} options
 * @returns {{ element: HTMLElement, show: (date: string) => void, reload: (date?: string) => void,
 *   setEnabled: (on: boolean, hint?: string) => void, status: string }}
 */
export function createMonthCalendar({ load, onPick, today = todayOnThisComputer }) {
  const state = {
    month: monthOf(today()), selected: today(), focus: today(), days: null, status: 'idle', message: '', enabled: true, token: 0,
  };
  const titleId = `rec-cal-title-${Math.random().toString(36).slice(2, 8)}`;
  const title = el('h3', { className: 'rec-cal-title', attrs: { id: titleId, 'aria-live': 'polite' } });
  const navButton = (delta, label, text) => el('button', {
    className: 'rec-btn rec-cal-nav', text, attrs: { type: 'button', 'aria-label': label, title: label }, on: { click: () => goMonth(delta) },
  });
  const prev = navButton(-1, 'Previous month', '‹');
  const next = navButton(1, 'Next month', '›');
  const body = el('tbody');
  const grid = el('table', { className: 'rec-cal-grid', attrs: { role: 'grid', 'aria-labelledby': titleId } }, [
    el('thead', {}, [el('tr', {}, WEEKDAYS.map(([short, long]) => el('th', { text: short, attrs: { scope: 'col', abbr: long } })))]),
    body,
  ]);
  const statusText = el('span');
  const retry = el('button', { className: 'rec-btn rec-cal-retry', text: 'Try again', attrs: { type: 'button', hidden: '' }, on: { click: () => fetchMonth() } });
  const status = el('p', { className: 'rec-cal-status', attrs: { role: 'status' } }, [statusText, retry]);
  const key = el('p', { className: 'rec-cal-key' }, [el('i', { className: 'rec-cal-dot', attrs: { 'aria-hidden': 'true' } }), el('span', { text: 'Has recordings' })]);
  const element = el('section', { className: 'rec-cal', attrs: { 'aria-label': 'Days with recordings' } }, [
    el('div', { className: 'rec-cal-head' }, [prev, title, next]), grid, status, key,
  ]);
  grid.addEventListener('keydown', onKey);

  function setStatus(kind, text) {
    state.status = kind;
    statusText.textContent = text;
    status.classList.toggle('rec-cal-error', kind === 'error');
    retry.hidden = kind !== 'error';
    element.setAttribute('aria-busy', String(kind === 'loading'));
  }

  function dayButton(day) {
    const date = `${state.month}-${pad(day)}`;
    const now = today();
    const future = date > now;
    const has = state.days ? state.days.has(day) : null;
    const isToday = date === now;
    const classes = ['rec-cal-day', has ? 'rec-cal-has' : '', isToday ? 'rec-cal-today' : '', date === state.selected ? 'rec-cal-selected' : ''];
    const button = el('button', {
      className: classes.filter(Boolean).join(' '),
      text: String(day),
      attrs: {
        type: 'button', 'data-date': date, 'aria-label': dayLabel(date, { has: future ? null : has, isToday }),
        'aria-pressed': String(date === state.selected), tabindex: date === state.focus ? '0' : '-1',
        'aria-current': isToday ? 'date' : undefined, disabled: future ? '' : undefined,
      },
      on: { click: () => pick(date) },
    });
    button.disabled = future;
    return button;
  }

  function render() {
    title.textContent = monthTitle(state.month);
    next.disabled = state.month >= monthOf(today());
    if (monthOf(state.focus) !== state.month) state.focus = state.month === monthOf(state.selected) ? state.selected : `${state.month}-01`;
    if (state.focus > today()) state.focus = today();
    body.replaceChildren(...monthGrid(state.month).map((week) => el('tr', {}, week.map((day) => el('td', {}, [day ? dayButton(day) : null])))));
  }

  async function fetchMonth() {
    const mine = ++state.token;
    state.days = null;
    render();
    if (!state.enabled) return;
    setStatus('loading', 'Finding the days with recordings…');
    try {
      const answer = await load(state.month);
      if (mine !== state.token) return;
      state.days = new Set((answer?.days ?? []).map(Number));
      render();
      setStatus('ready', summaryText({ days: [...state.days], source: answer?.source }));
    } catch (err) {
      if (mine !== state.token) return;
      setStatus('error', `Couldn't find the days with recordings. ${err?.message ?? ''}`.trim());
    }
  }

  function goMonth(delta) {
    const month = shiftMonth(state.month, delta);
    if (month > monthOf(today())) return;
    state.month = month;
    fetchMonth();
  }

  function pick(date) {
    if (date > today()) return;
    state.selected = date;
    state.focus = date;
    render();
    focusDay();
    onPick(date);
  }

  function focusDay() {
    [...body.querySelectorAll('button')].find((b) => b.getAttribute('data-date') === state.focus)?.focus?.();
  }

  function onKey(event) {
    const date = moveDate(state.focus, event.key);
    if (!date) return;
    event.preventDefault();
    if (date > today()) return;
    state.focus = date;
    if (monthOf(date) !== state.month) {
      state.month = monthOf(date);
      fetchMonth();
    } else {
      render();
    }
    focusDay();
  }

  return Object.freeze({
    element,
    /** Marks the page's chosen day, switching month when needed. @param {string} date "YYYY-MM-DD" */
    show(date) {
      if (dateMs(date) === null) return;
      state.selected = date;
      state.focus = date;
      if (monthOf(date) !== state.month) {
        state.month = monthOf(date);
        fetchMonth();
      } else {
        render();
      }
    },
    /**
     * Asks again (another recorder or camera), for the month of `date` when given.
     * @param {string} [date] "YYYY-MM-DD"
     */
    reload(date) {
      if (date && dateMs(date) !== null) {
        state.selected = date;
        state.focus = date;
        state.month = monthOf(date);
      }
      fetchMonth();
    },
    /** Off: no marks, only a hint (e.g. "All cameras" is chosen). */
    setEnabled(on, hint = '') {
      state.enabled = on;
      if (!on) {
        state.token += 1;
        state.days = null;
        render();
        setStatus('idle', hint);
      }
    },
    /** For tests: the state shown. */
    get status() { return state.status; },
  });
}
