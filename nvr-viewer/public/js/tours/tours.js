// Wall tours on the live wall. A running tour puts each screen on the wall as an unsaved
// arrangement; Stop puts back the wall as it was. Changing the wall by hand (a camera dropped on a
// tile, another view or layout) ends the tour and keeps that change. The tiles of the screen before
// are replaced, so their video stops: a tour never plays more cameras than the screen shows.
import { createListSaver } from '../list-save.js';
import { shapeCount } from '../shapes.js';
import { createTourBar } from './tour-bar.js';
import { createTourRunner } from './tour-runner.js';
import { openTourEditor } from './tour-editor.js';
import { cleanTours, tourFromSearch, tourPages } from './tour-model.js';
import { caps } from '../caps.js';

const TICK_MS = 500;

/**
 * Whether the wall was changed by hand since the tour put `set` there (selecting or enlarging a
 * tile is not a change). Pure, for tests.
 * @param {object} wall @param {object} set @returns {boolean}
 */
export function editedByHand(wall, set) {
  return wall.viewId !== set.viewId || wall.page !== set.page
    || JSON.stringify(wall.shape) !== JSON.stringify(set.shape) || JSON.stringify(wall.tiles) !== JSON.stringify(set.tiles);
}

/**
 * The wall showing one screen of a tour. Pure, for tests.
 * @param {object} wall @param {import('./tour-model.js').TourPage} page @returns {object}
 */
export function wallForPage(wall, page) {
  return { ...wall, viewId: null, dirty: false, enlarged: null, shape: page.shape, layout: shapeCount(page.shape), tiles: page.tiles, page: 0, selectedSlot: 0 };
}

/**
 * @param {{ host: HTMLElement, getState: () => object, setWall: (wall: object) => void,
 *   context: () => import('./tour-model.js').TourContext, fullScreen: { isOn: () => boolean, toggle: (on: boolean) => void },
 *   goLive: () => void, showMessage: (kind: string, text: string) => void, onChange: () => void }} deps
 */
export function createTours({ host, getState, setWall, context, fullScreen, goLive, showMessage, onChange }) {
  let tours = [];
  const server = createListSaver({ path: 'api/tours', key: 'tours' });
  let status = 'loading';
  /** { tour, runner, before, set, timer } while a tour runs */
  let running = null;
  const bar = createTourBar(host, {
    onPrevious: () => running?.runner.previous(),
    onNext: () => running?.runner.next(),
    onPauseToggle: () => { if (!running) return; if (running.runner.isPaused()) running.runner.resume(); else running.runner.pause(); renderBar(); },
    onFullScreen: () => fullScreen.toggle(true),
    onStop: () => stop(),
  });

  const pages = () => (running ? tourPages(running.tour, context()) : []);

  function show(index) {
    const page = pages()[index];
    if (!running || !page) return;
    running.set = wallForPage(getState().wall, page);
    running.shown = true;
    setWall(running.set);
  }

  function renderBar() {
    if (!running) { bar.render(null); return; }
    const s = running.runner.status();
    const page = pages()[s.index];
    bar.render({
      name: running.tour.name, label: page?.label ?? '', page: page?.page ?? 0, pages: page?.pages ?? 1,
      position: s.index, count: s.count, remainingSecs: s.remainingSecs, state: s.state, fullScreen: fullScreen.isOn(),
    });
  }

  function tick() {
    if (!running) return;
    // One camera enlarged, or a replay playing on a tile: wait for it.
    if (getState().wall.enlarged || host.querySelector('.tile.replaying')) running.runner.noteUse();
    // Cameras were not known yet when the tour started: show the first screen once they are.
    if (!running.shown && pages().length) show(0);
    else running.runner.tick();
    renderBar();
  }

  const fromWall = (e) => !e.target.closest?.('.tour-bar');
  host.addEventListener('pointermove', (e) => { if (fromWall(e)) running?.runner.noteLook(); }, { passive: true });
  ['pointerdown', 'wheel', 'keydown'].forEach((type) => host.addEventListener(type, (e) => {
    if (fromWall(e)) running?.runner.noteUse();
  }, { passive: true }));

  /** @param {string} id @param {{ full?: boolean }} [opts]  full: full screen too (a wall screen) */
  function start(id, { full = false } = {}) {
    const tour = tours.find((t) => t.id === id);
    if (!tour) { showMessage('error', 'That tour does not exist any more.'); return; }
    const before = running?.before ?? getState().wall;
    if (running) clearInterval(running.timer);
    running = { tour, before, set: null, shown: false, runner: null, timer: null };
    running.runner = createTourRunner({ secs: tour.secs, count: () => pages().length, onShow: show });
    goLive();
    if (full) fullScreen.toggle(true);
    if (pages().length) running.runner.start();
    running.timer = setInterval(tick, TICK_MS);
    renderBar();
    onChange();
  }

  /** @param {{ restore?: boolean }} [opts]  restore: put the wall back as it was before the tour */
  function stop({ restore = true } = {}) {
    if (!running) return;
    const { before, timer } = running;
    clearInterval(timer);
    running = null;
    bar.render(null);
    if (restore) setWall(before);
    onChange();
  }

  async function save(next) {
    try {
      tours = cleanTours((await server.save(next)).items ?? next);
    } catch (err) {
      // Someone else saved first: show their tours; the editor says this change wasn't saved.
      if (err?.latest?.items) {
        tours = cleanTours(err.latest.items);
        onChange();
      }
      throw err;
    }
    if (running && !tours.some((t) => t.id === running.tour.id)) stop();
    else if (running) running.tour = tours.find((t) => t.id === running.tour.id);
    onChange();
  }

  const editor = (startId) => {
    const ctx = context();
    openTourEditor({ tours, ctx, startId, save, start: (id) => start(id) });
  };

  return Object.freeze({
    async load() {
      try {
        tours = cleanTours((await server.read()).items);
        status = 'ready';
      } catch {
        status = 'error';
      }
      onChange();
    },
    start,
    stop,
    isRunning: () => running !== null,
    /** The name on the View button while a tour runs. */
    label: () => (running ? `Tour: ${running.tour.name}` : ''),
    /** Called on every render: a wall changed by hand ends the tour (keeping the change). */
    check() {
      if (running?.set && editedByHand(getState().wall, running.set)) stop({ restore: false });
    },
    /** A link such as ?tour=night-watch-1a2b starts that tour full screen once the tours are read. */
    startFromLink(search = window.location.search) {
      const id = tourFromSearch(search);
      if (id && tours.some((t) => t.id === id)) start(id, { full: true });
      else if (id && status === 'ready') showMessage('error', 'The tour in this link does not exist any more. Open the View menu to pick another.');
    },
    /** Items for the View menu. */
    menuItems() {
      const items = tours.map((t) => ({
        label: t.name, icon: 'slideshow', checked: running?.tour.id === t.id, onSelect: () => start(t.id),
      }));
      if (status === 'error') items.push({ label: 'Tours are not available', reason: 'The server did not answer', disabled: true });
      return [
        { heading: 'Tours' },
        ...items,
        running ? { label: 'Stop the tour', icon: 'stop', onSelect: () => stop() } : null,
        status === 'ready' && caps.can('tours.manage') && caps.feature('live.tours')
          ? { label: tours.length ? 'New tour or change one…' : 'New tour…', icon: 'pencil-simple', onSelect: () => editor(running?.tour.id ?? '') } : null,
      ].filter(Boolean);
    },
  });
}
