// The Recordings page's small building blocks: the controls row under the picture, the legend
// under the day bar, and the tabs that switch between its views. Used by index.js.
import { el } from '../dom.js';
import { TYPE_LABELS } from './timeline.js';
import { SPEEDS, speedLabel } from './clip-viewer.js';

const JUMPS = Object.freeze([[-300, '−5 min'], [-30, '−30 s'], [30, '+30 s'], [300, '+5 min']]);
export const ZOOM_STEP = 1.25;

/** The speed picker, where recordings play at any speed; hidden otherwise. */
function buildSpeed(onSpeed) {
  const select = el('select', {
    className: 'rec-select rec-speed', attrs: { 'aria-label': 'Playback speed', title: 'Playback speed (or hold the picture, or the spacebar, for 2×)', hidden: '' },
    on: { change: (e) => onSpeed(Number(e.target.value)) },
  }, SPEEDS.map((s) => el('option', { text: speedLabel(s), attrs: { value: String(s) } })));
  select.value = '1';
  return select;
}

/** The controls row: play/pause, jumps, speed, zoom, a time to go to and the clock. */
export function buildControls(onToggle, onJump, onZoom, onSpeed, onGoTo) {
  const toggle = el('button', { className: 'rec-btn rec-btn-main', text: 'Play', attrs: { type: 'button' }, on: { click: onToggle } });
  const jumps = JUMPS.map(([secs, label]) => el('button', {
    className: 'rec-btn', text: label, attrs: { type: 'button', title: `Jump ${label}` }, on: { click: () => onJump(secs) },
  }));
  const zoomButton = (factor, label, title) => el('button', {
    className: 'rec-btn rec-btn-zoom', text: label, attrs: { type: 'button', title, 'aria-label': title }, on: { click: () => onZoom(factor) },
  });
  const zoom = el('div', { className: 'rec-zoom', attrs: { role: 'group', 'aria-label': 'Zoom into the picture' } }, [
    zoomButton(1 / ZOOM_STEP, '−', 'Zoom out'), zoomButton(ZOOM_STEP, '+', 'Zoom in (or scroll on the picture)'),
  ]);
  const clock = el('div', { className: 'rec-clock', attrs: { 'aria-live': 'off' } });
  const speed = buildSpeed(onSpeed);
  const time = el('input', { className: 'rec-goto-time', attrs: { type: 'time', 'aria-label': 'Go to this time of the day' } });
  const go = el('button', { className: 'rec-btn', text: 'Go', attrs: { type: 'submit' } });
  const goTo = el('form', { className: 'rec-goto', attrs: { novalidate: '' }, on: { submit: (e) => { e.preventDefault(); onGoTo(time.value); } } }, [
    el('label', { className: 'rec-goto-label' }, [el('span', { text: 'Go to' }), time]), go,
  ]);
  const row = el('div', { className: 'rec-controls' }, [jumps[0], jumps[1], toggle, jumps[2], jumps[3], speed, zoom, goTo, clock]);
  return { row, toggle, jumps, clock, speed, goTo: [time, go] };
}

/** The legend under the day bar. */
export const legend = () => el('div', { className: 'rec-legend' }, ['continuous', 'motion', 'event', 'alarm'].map((t) => (
  el('span', {}, [el('i', { className: `rec-swatch rec-type-${t}` }), TYPE_LABELS[t]]))));

/** The views of the section, in order. */
export const VIEWS = Object.freeze([['timeline', 'Timeline'], ['events', 'Events'], ['bookmarks', 'Bookmarks'], ['sync', 'Several cameras']]);

/**
 * The tabs of the section: the day timeline, the events list, bookmarks and several cameras together.
 * @param {(view: string) => void} onPick
 */
export function createTabs(onPick) {
  const buttons = Object.fromEntries(VIEWS.map(([view, label]) => [view, el('button', {
    className: 'rec-tab', text: label, attrs: { type: 'button', role: 'tab', 'aria-selected': String(view === 'timeline') },
    on: { click: () => onPick(view) },
  })]));
  const element = el('div', { className: 'rec-tabs', attrs: { role: 'tablist', 'aria-label': 'Recordings view' } }, Object.values(buttons));
  const select = (view) => Object.entries(buttons).forEach(([v, b]) => b.setAttribute('aria-selected', String(v === view)));
  return { element, select };
}
