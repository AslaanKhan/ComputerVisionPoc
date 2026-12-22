// The small bar over the wall while a tour runs: what is on screen, when the next screen comes,
// and Previous / Pause / Next / Full screen / Stop. Built once; each tick only updates its text.
import { el } from '../dom.js';
import { icon } from '../icons.js';

/**
 * @typedef {{ name: string, label: string, page: number, pages: number, position: number, count: number,
 *   remainingSecs: number, state: import('./tour-runner.js').RunnerStatus['state'], fullScreen: boolean }} TourBarModel
 */

/** The sentence under the tour's name. Pure, for tests. @param {TourBarModel} m @returns {string} */
export function tourBarStatus(m) {
  if (m.state === 'empty') return 'No camera to show right now. The tour carries on when one sends a picture again.';
  if (m.state === 'paused') return 'Paused. Press Resume to carry on.';
  if (m.state === 'using') return 'Waiting while you use the wall; it carries on after a minute.';
  if (m.state === 'looking') return 'Waiting while you look.';
  return `Next in ${m.remainingSecs} s`;
}

/** Where the tour is, e.g. "Shop floor · page 2 of 3 · screen 4 of 9". Pure, for tests. @param {TourBarModel} m */
export function tourBarWhere(m) {
  if (m.state === 'empty' || !m.count) return '';
  const page = m.pages > 1 ? ` · page ${m.page + 1} of ${m.pages}` : '';
  return `${m.label || 'Cameras'}${page} · screen ${m.position + 1} of ${m.count}`;
}

/**
 * @param {HTMLElement} host  the wall
 * @param {{ onPrevious: () => void, onNext: () => void, onPauseToggle: () => void, onFullScreen: () => void, onStop: () => void }} on
 * @returns {{ render: (model: TourBarModel|null) => void }}
 */
export function createTourBar(host, on) {
  const button = (iconName, label, title, handler, className = 'tour-btn') => el('button', {
    className, attrs: { type: 'button', title, 'aria-label': title },
    on: { click: (e) => { e.stopPropagation(); handler(); } },
  }, [icon(iconName, { size: 15 }), label ? el('span', { text: label }) : null]);

  const name = el('strong', { className: 'tour-name' });
  const where = el('span', { className: 'tour-where' });
  // The countdown is not announced; a change of state (paused, waiting, nothing to show) is.
  const countdown = el('span', { className: 'tour-status' });
  const status = el('span', { className: 'tour-status', attrs: { 'aria-live': 'polite' } });
  const pause = button('pause', 'Pause', 'Pause the tour', on.onPauseToggle);
  const full = button('corners-out', '', 'Full screen: show only the video', on.onFullScreen);
  const bar = el('div', { className: 'tour-bar', attrs: { role: 'region', 'aria-label': 'Tour' } }, [
    icon('slideshow', { size: 18 }),
    el('div', { className: 'tour-text' }, [el('div', {}, [name, where]), countdown, status]),
    el('div', { className: 'tour-actions' }, [
      button('caret-left', '', 'Previous screen', on.onPrevious),
      pause,
      button('caret-right', '', 'Next screen', on.onNext),
      full,
      button('stop', 'Stop tour', 'Stop the tour and go back to the wall as it was', on.onStop, 'tour-btn tour-stop'),
    ]),
  ]);
  bar.hidden = true;
  host.append(bar);

  return Object.freeze({
    render(model) {
      bar.hidden = !model;
      if (!model) return;
      name.textContent = model.name;
      where.textContent = tourBarWhere(model);
      const text = tourBarStatus(model);
      const running = model.state === 'running';
      countdown.textContent = running ? text : '';
      if (status.textContent !== (running ? '' : text)) status.textContent = running ? '' : text;
      const paused = model.state === 'paused';
      pause.replaceChildren(icon(paused ? 'play' : 'pause', { size: 15 }), el('span', { text: paused ? 'Resume' : 'Pause' }));
      pause.title = paused ? 'Carry on with the tour' : 'Pause the tour';
      pause.setAttribute('aria-label', pause.title);
      full.hidden = model.fullScreen;
      bar.classList.toggle('waiting', model.state !== 'running');
    },
  });
}
