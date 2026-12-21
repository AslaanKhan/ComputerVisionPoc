import { el } from './dom.js';
import { api } from './api.js';

const CLOCK_TICK_MS = 50;

/** "1.8 s (last 2.1 s)" from { median, last } in ms; "–" without numbers. */
export function formatSpread(spread) {
  if (!spread) return '–';
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`;
  return spread.last === spread.median ? s(spread.median) : `${s(spread.median)} (last ${s(spread.last)})`;
}

/** "Shop · camera 3 · sub" for a stats row. */
export function streamLabel(row) {
  const who = [row.recorder, row.cameraNo ? `camera ${row.cameraNo}` : null, row.quality].filter(Boolean);
  return who.length ? who.join(' · ') : row.stream;
}

/** "4 (1 warm, 1 without video)" */
export function startsText(row) {
  const extra = [row.warmStarts ? `${row.warmStarts} warm` : null, row.failed ? `${row.failed} without video` : null].filter(Boolean);
  return `${row.starts}${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

/** The clock for a glass-to-glass check: hours to milliseconds. @param {Date} d */
export const clockText = (d) => `${d.toLocaleTimeString([], { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;

/**
 * "Live video start times" in the technical tools: per stream, how long the server waited for
 * go2rtc's first video and the browser for its first picture, and how far behind live it plays.
 * @returns {{ node: HTMLElement, refresh: () => Promise<void> }}
 */
export function createLiveStarts() {
  const body = el('tbody');
  const note = el('p', { className: 'diag-hint' });
  const clock = el('output', { className: 'diag-clock mono', attrs: { 'aria-live': 'off' } });
  let clockTimer = null;
  const clockBtn = el('button', {
    className: 'btn btn-sm', text: 'Show a clock', attrs: { type: 'button', 'aria-pressed': 'false' },
    on: { click: () => toggleClock() },
  });

  function toggleClock() {
    const on = !clockTimer;
    clockBtn.setAttribute('aria-pressed', String(on));
    clockBtn.textContent = on ? 'Hide the clock' : 'Show a clock';
    if (on) {
      clockTimer = setInterval(() => { clock.textContent = clockText(new Date()); }, CLOCK_TICK_MS);
    } else {
      clearInterval(clockTimer);
      clockTimer = null;
      clock.textContent = '';
    }
  }

  const head = el('thead', {}, [el('tr', {}, ['Stream', 'Starts', 'Server: first video', 'Browser: first picture', 'Behind live'].map((t) => el('th', { text: t, attrs: { scope: 'col' } })))]);
  const node = el('section', { className: 'diag-section', attrs: { 'aria-labelledby': 'diag-live-title' } }, [
    el('h3', { className: 'diag-subhead', text: 'Live video start times', attrs: { id: 'diag-live-title' } }),
    el('div', { className: 'diag-table-wrap' }, [el('table', { className: 'diag-table' }, [head, body])]),
    note,
    el('p', { className: 'diag-hint', text: 'Full delay (camera to screen): put a camera tile next to this clock and take one photo or screenshot; the camera\'s own time stamp minus this clock is the delay.' }),
    el('div', { className: 'diag-row' }, [clockBtn, clock]),
  ]);

  async function refresh() {
    let data;
    try { data = await api.liveStats(); } catch { return; }
    const rows = data.streams ?? [];
    body.replaceChildren(...(rows.length ? rows.map((r) => el('tr', {}, [
      el('td', { text: streamLabel(r) }),
      el('td', { text: startsText(r) }),
      el('td', { text: formatSpread(r.serverMs) }),
      el('td', { text: formatSpread(r.browserMs) }),
      el('td', { text: formatSpread(r.bufferMs) }),
    ])) : [el('tr', {}, [el('td', { text: 'No live video started yet.', attrs: { colspan: '5' } })])]));
    const warm = data.warm ?? { holdSecs: 0, held: [] };
    note.textContent = warm.holdSecs
      ? `Sub streams keep running ${warm.holdSecs} s after the last viewer, so a tile that comes back starts at once (${warm.held.length} running unwatched now).`
      : 'Unwatched sub streams stop at once (NVR_APP_WARM_SECS=0).';
  }

  return { node, refresh };
}
