/**
 * The weekly grid of the share dialog (spec §8.2, §13): seven days by 24 hours, each hour on or off.
 * It reads and writes the grant's `schedule.windows` ({days: ISO weekdays, from: 'HH:MM', to: 'HH:MM'
 * or '24:00'}); a window that crosses midnight is shown on the hours it covers. One tab stop: the arrow
 * keys move, Space or Enter turns an hour on or off, and dragging paints.
 */
import { el } from '../dom.js';

export const DAY_NAMES = Object.freeze(['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']);
const LONG_DAYS = Object.freeze(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
const HOURS = 24;
export const MAX_WINDOWS = 28;

const hh = (h) => `${String(h).padStart(2, '0')}:00`;
const hourOf = (text, end) => {
  if (end && text === '24:00') return HOURS;
  const m = /^(\d\d):(\d\d)$/.exec(String(text ?? ''));
  if (!m) return null;
  const minutes = Number(m[1]) * 60 + Number(m[2]);
  return end ? Math.ceil(minutes / 60) : Math.floor(minutes / 60); // shown to the hour
};
const key = (day, hour) => `${day}:${hour}`;

/**
 * The hours a schedule covers, as "day:hour" keys (day 1 = Monday).
 * @param {{ days: number[], from: string, to: string }[]} windows
 * @returns {Set<string>}
 */
export function cellsFromWindows(windows = []) {
  const cells = new Set();
  for (const w of windows) {
    const from = hourOf(w.from, false);
    const to = hourOf(w.to, true);
    if (from === null || to === null || from === to) continue;
    for (const day of w.days ?? []) {
      const next = day === 7 ? 1 : day + 1;
      if (from < to) for (let h = from; h < to; h += 1) cells.add(key(day, h));
      else {
        for (let h = from; h < HOURS; h += 1) cells.add(key(day, h));
        for (let h = 0; h < to; h += 1) cells.add(key(next, h));
      }
    }
  }
  return cells;
}

/** The runs of hours that are on in one day, as [from, to). */
function runsOf(cells, day) {
  const runs = [];
  let start = null;
  for (let h = 0; h <= HOURS; h += 1) {
    const on = h < HOURS && cells.has(key(day, h));
    if (on && start === null) start = h;
    if (!on && start !== null) { runs.push([start, h]); start = null; }
  }
  return runs;
}

/**
 * The windows for a set of hours: one window per stretch of hours, with every day that has it.
 * @param {Set<string>} cells
 * @returns {{ days: number[], from: string, to: string }[]}
 */
export function windowsFromCells(cells) {
  const byRun = new Map();
  for (let day = 1; day <= 7; day += 1) {
    for (const [from, to] of runsOf(cells, day)) {
      const k = `${from}-${to}`;
      byRun.set(k, { from, to, days: [...(byRun.get(k)?.days ?? []), day] });
    }
  }
  return [...byRun.values()]
    .sort((a, b) => a.days[0] - b.days[0] || a.from - b.from)
    .map((r) => ({ days: r.days, from: hh(r.from), to: r.to === HOURS ? '24:00' : hh(r.to) }));
}

const dayList = (days) => (days.length === 7 ? 'Every day'
  : days.join(',') === '1,2,3,4,5' ? 'Weekdays'
    : days.join(',') === '6,7' ? 'Weekends' : days.map((d) => DAY_NAMES[d - 1]).join(', '));

/** Plain words for a schedule: "Weekdays 09:00–18:00 (Asia/Kolkata)". */
export function scheduleText(schedule) {
  if (!schedule?.windows?.length) return '';
  const parts = schedule.windows.map((w) => `${dayList(w.days)} ${w.from}–${w.to}`);
  return `${parts.join('; ')}${schedule.tz ? ` (${schedule.tz.replace(/_/g, ' ')})` : ''}`;
}

const PRESETS = Object.freeze([
  { label: 'Weekdays 9 to 6', cells: () => cellsFromWindows([{ days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00' }]) },
  { label: 'Nights', cells: () => cellsFromWindows([{ days: [1, 2, 3, 4, 5, 6, 7], from: '20:00', to: '08:00' }]) },
  { label: 'Clear', cells: () => new Set() },
]);

function cellButton(day, hour, state) {
  const cell = el('button', {
    className: 'share-cell',
    attrs: { type: 'button', role: 'gridcell', tabindex: '-1', 'aria-label': `${LONG_DAYS[day - 1]} ${hh(hour)} to ${hour === 23 ? '24:00' : hh(hour + 1)}` },
  });
  const paint = () => { cell.setAttribute('aria-selected', String(state.cells.has(key(day, hour)))); };
  paint();
  return { cell, paint };
}

/**
 * @param {{ windows?: object[], onChange?: () => void }} [opts]
 * @returns {{ node: HTMLElement, windows: () => object[], isEmpty: () => boolean }}
 */
export function scheduleGrid({ windows = [], onChange = () => undefined } = {}) {
  const state = { cells: cellsFromWindows(windows), focus: [1, 9], painting: null };
  const cells = new Map();
  const set = (day, hour, on) => {
    const k = key(day, hour);
    state.cells = new Set(state.cells);
    if (on) state.cells.add(k); else state.cells.delete(k);
    cells.get(k).paint();
    onChange();
  };
  const moveTo = (day, hour) => {
    const [d0, h0] = state.focus;
    cells.get(key(d0, h0)).cell.setAttribute('tabindex', '-1');
    state.focus = [day, hour];
    const target = cells.get(key(day, hour)).cell;
    target.setAttribute('tabindex', '0');
    target.focus();
  };
  const rows = [1, 2, 3, 4, 5, 6, 7].map((day) => {
    const buttons = [];
    for (let hour = 0; hour < HOURS; hour += 1) {
      const c = cellButton(day, hour, state);
      cells.set(key(day, hour), c);
      c.cell.addEventListener('click', (e) => {
        if (e.detail > 0) return; // a pointer click: pointerdown already did it; 0 is Space or Enter
        set(day, hour, !state.cells.has(key(day, hour)));
      });
      c.cell.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        state.painting = !state.cells.has(key(day, hour));
        set(day, hour, state.painting);
      });
      c.cell.addEventListener('pointerenter', () => { if (state.painting !== null) set(day, hour, state.painting); });
      c.cell.addEventListener('keydown', (e) => keyDown(e, day, hour));
      buttons.push(c.cell);
    }
    return el('div', { className: 'share-grid-row', attrs: { role: 'row' } }, [
      el('span', { className: 'share-grid-day', text: DAY_NAMES[day - 1], attrs: { role: 'rowheader', title: LONG_DAYS[day - 1] } }),
      ...buttons,
    ]);
  });
  cells.get(key(...state.focus)).cell.setAttribute('tabindex', '0');

  function keyDown(e, day, hour) {
    const moves = { ArrowRight: [0, 1], ArrowLeft: [0, -1], ArrowDown: [1, 0], ArrowUp: [-1, 0] };
    if (moves[e.key]) {
      e.preventDefault();
      const [dd, dh] = moves[e.key];
      moveTo(Math.min(7, Math.max(1, day + dd)), Math.min(HOURS - 1, Math.max(0, hour + dh)));
    } else if (e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      moveTo(day, e.key === 'Home' ? 0 : HOURS - 1);
    }
  }

  const hoursHead = el('div', { className: 'share-grid-row share-grid-hours', attrs: { 'aria-hidden': 'true' } }, [
    el('span'), ...Array.from({ length: HOURS }, (_, h) => el('span', { text: h % 3 === 0 ? String(h) : '' })),
  ]);
  const presets = el('div', { className: 'share-grid-presets' }, PRESETS.map((p) => el('button', {
    className: 'btn btn-sm btn-quiet', text: p.label, attrs: { type: 'button' },
    on: { click: () => { state.cells = p.cells(); cells.forEach((c) => c.paint()); onChange(); } },
  })));
  const grid = el('div', { className: 'share-grid', attrs: { role: 'grid', 'aria-multiselectable': 'true', 'aria-label': 'Hours of the week when the share works' } }, [hoursHead, ...rows]);
  const stopPainting = () => { state.painting = null; };
  grid.addEventListener('pointerup', stopPainting);
  grid.addEventListener('pointerleave', stopPainting);
  return {
    node: el('div', { className: 'share-grid-wrap' }, [grid, presets]),
    windows: () => windowsFromCells(state.cells),
    isEmpty: () => state.cells.size === 0,
  };
}
