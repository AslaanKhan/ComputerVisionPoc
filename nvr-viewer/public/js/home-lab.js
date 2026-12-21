/**
 * Home's "AI lab today" block (local lab server only): today's findings in counts, and the
 * cameras being watched unattended. Read-only: watching is started and stopped in the AI Lab.
 */
import { el } from './dom.js';
import { icon } from './icons.js';

/** "12" or "500+" when the lab had more than one page of findings. */
const count = (n, more) => `${n}${more ? '+' : ''}`;

function todayLine(today, error) {
  if (error) return el('p', { className: 'muted', text: `Today's findings could not be read: ${error}` });
  if (!today) return el('p', { className: 'muted', text: 'Reading today\'s findings…' });
  const facts = [
    ['People seen', count(today.people, today.more)],
    ['Faces read', count(today.faces, today.more)],
    ['Other things', count(today.other, today.more)],
  ];
  return el('dl', { className: 'home-counts' }, facts.flatMap(([label, value]) => [
    el('div', {}, [el('dt', { text: label }), el('dd', { className: 'mono', text: value })]),
  ]));
}

function watchList(watch, error) {
  if (error) return el('p', { className: 'muted', text: `Watching status could not be read: ${error}` });
  if (!watch) return null;
  if (!watch.rows.length) return el('p', { className: 'muted', text: 'No camera is being watched.' });
  return el('ul', { className: 'home-list home-watch' }, watch.rows.map((r) => el('li', {}, [
    el('span', { className: `dot ${r.tone}` }),
    el('span', { className: 'home-problem-name', text: r.name }),
    el('span', { className: 'home-problem-text', text: r.label }),
  ])));
}

/**
 * @param {HTMLElement} slot
 * @param {{ today: object|null, todayError?: string, watch: object|null, watchError?: string }} data
 * @param {(sub?: string) => void} onLab
 */
export function renderLabToday(slot, data, onLab) {
  slot.replaceChildren(el('section', { className: 'home-block', attrs: { 'aria-labelledby': 'home-lab-title' } }, [
    el('div', { className: 'home-block-head' }, [
      el('h2', { text: 'AI lab today', attrs: { id: 'home-lab-title' } }),
      el('button', { className: 'btn btn-quiet btn-sm', attrs: { type: 'button' }, on: { click: () => onLab('') } }, [
        'Open AI Lab', icon('arrow-right', { size: 14 }),
      ]),
    ]),
    todayLine(data.today, data.todayError),
    el('h3', { className: 'home-subhead', text: 'Watching now' }),
    watchList(data.watch, data.watchError),
  ]));
}
