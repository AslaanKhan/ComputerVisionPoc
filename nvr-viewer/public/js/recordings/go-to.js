// "Go to a time" in the full-screen player: a day, a time to type or pick, and that whole day as one
// bar, so any moment is one tap away without scrolling the timeline to it.
import { el } from '../dom.js';
import { icon } from '../icons.js';
import { DAY_SECS, dateOf, dayStart, formatClock, timeOn, timeOfDay } from './clock.js';
import { createTimeline } from './timeline.js';

/**
 * @param {{ source: Pick<ReturnType<typeof import('./day-source.js').createDaySource>, 'want'|'day'>, limit: () => number,
 *   onGo: (secs: number) => void, onToggle: (isOpen: boolean) => void, onChange: () => void,
 *   previewOf: (secs: number) => Promise<{ url: string, at: number }|null> }} deps
 *   onGo: a moment was chosen (the panel has closed); onChange: something in it was used
 */
export function createGoTo({ source, limit, onGo, onToggle, onChange, previewOf }) {
  let playhead = null;
  const day = el('input', { className: 'rec-full-time', attrs: { type: 'date', 'aria-label': 'Day to go to' }, on: { change: () => draw() } });
  const time = el('input', { className: 'rec-full-time', attrs: { type: 'time', 'aria-label': 'Time to go to' } });
  const step = (delta, name, label) => el('button', { className: 'rec-full-btn', attrs: { type: 'button', title: label, 'aria-label': label }, on: { click: () => shift(delta) } }, [icon(name, { size: 20 })]);
  const before = step(-1, 'caret-left', 'Day before');
  const after = step(1, 'caret-right', 'Day after');
  const said = el('span', { className: 'rec-full-length', attrs: { role: 'status' } });
  const bar = createTimeline({ onPick: (secs) => go(secs), label: 'The whole day: choose a moment' });
  bar.setPreview(previewOf);
  const element = el('form', { className: 'rec-full-goto', attrs: { 'aria-label': 'Go to a time', novalidate: '' } }, [
    el('div', { className: 'rec-full-goto-row' }, [
      before, day, after, time,
      el('button', { className: 'rec-full-go', text: 'Go', attrs: { type: 'submit' } }),
      el('button', { className: 'rec-full-text', text: 'Close', attrs: { type: 'button' }, on: { click: () => close() } }),
    ]),
    said, bar.element,
  ]);
  element.hidden = true;

  /** The chosen day's bar, as far as it is known; its answer draws it again. */
  function draw() {
    const start = dayStart(day.value);
    after.disabled = start === null || start + DAY_SECS > limit();
    said.textContent = '';
    if (start === null) return;
    source.want([day.value]);
    bar.setDay(start, source.day(day.value).spans.map((s) => ({ ...s, start: formatClock(s.start), end: formatClock(s.end) })));
    bar.setPlayhead(playhead !== null && dateOf(playhead) === day.value ? playhead : null);
    onChange();
  }

  function shift(delta) {
    const start = dayStart(day.value) ?? dayStart(dateOf(limit()));
    const next = start + delta * DAY_SECS;
    if (next > limit()) return;
    day.value = dateOf(next);
    draw();
  }

  function go(secs) {
    if (secs > limit()) { said.textContent = 'That time has not been recorded yet.'; return; }
    close();
    onGo(secs);
  }

  function submit(e) {
    e.preventDefault();
    const secs = timeOn(day.value, time.value);
    if (secs === null) { said.textContent = 'Enter a day and a time.'; return; }
    go(secs);
  }
  element.addEventListener('submit', submit);

  function close() {
    if (element.hidden) return;
    element.hidden = true;
    onToggle(false);
  }

  return Object.freeze({
    element,
    isOpen: () => !element.hidden,
    /** @param {number} secs  the moment on screen */
    open(secs) {
      playhead = secs;
      day.value = dateOf(secs);
      day.setAttribute('max', dateOf(limit()));
      time.value = timeOfDay(secs).slice(0, 5);
      element.hidden = false;
      draw();
      onToggle(true);
    },
    close,
    /** More is known of the days. */
    redraw() { if (!element.hidden) draw(); },
  });
}
