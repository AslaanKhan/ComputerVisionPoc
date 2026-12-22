import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanTours, kioskLink, stepLabel, tourFromSearch, tourIdFor, tourPages } from '../public/js/tours/tour-model.js';
import { LOOK_HOLD_MS, USE_HOLD_MS, createTourRunner } from '../public/js/tours/tour-runner.js';
import { tourBarStatus, tourBarWhere } from '../public/js/tours/tour-bar.js';
import { editedByHand, wallForPage } from '../public/js/tours/tours.js';
import { stepChoices, withSavedTour } from '../public/js/tours/tour-editor.js';

const A = 'aaaaaaaa';
const B = 'bbbbbbbb';
const ref = (nvrId, cameraNo) => ({ nvrId, cameraNo });
const allRefs = [ref(A, 1), ref(A, 2), ref(A, 3), ref(B, 1), ref(B, 2)];
const ctx = (overrides = {}) => ({
  views: [{ id: 'shop', name: 'Shop', shape: '4', tiles: [ref(B, 2), null, ref(A, 1), null] }],
  nvrs: [{ id: A, name: 'Front' }, { id: B, name: 'Back' }],
  allRefs,
  isPlayable: () => true,
  ...overrides,
});
const tour = (steps, extra = {}) => ({ id: 't-1', name: 'T', secs: 10, skipOffline: true, steps, ...extra });

test('cleanTours keeps only well-formed tours and steps', () => {
  const list = cleanTours([
    { id: 'ok-1', name: 'Ok', secs: 1, steps: [{ kind: 'view', id: 'all' }, { kind: 'bad', id: 'x' }] },
    { id: 'no steps', name: 'x', secs: 10, steps: [] },
    { id: 'empty-1', name: 'x', steps: [{ kind: 'camera', id: '1' }] },
    null,
  ]);
  assert.equal(list.length, 1);
  assert.equal(list[0].secs, 5);
  assert.equal(list[0].skipOffline, true);
  assert.deepEqual(list[0].steps, [{ kind: 'view', id: 'all' }]);
  assert.deepEqual(cleanTours('nope'), []);
});

test('stepLabel names each step, or null when it is gone', () => {
  assert.equal(stepLabel({ kind: 'view', id: 'all' }, ctx()), 'All cameras');
  assert.equal(stepLabel({ kind: 'view', id: 'shop' }, ctx()), 'Shop');
  assert.equal(stepLabel({ kind: 'recorder', id: B }, ctx()), 'All cameras of Back');
  assert.equal(stepLabel({ kind: 'view', id: 'gone' }, ctx()), null);
});

test('tourPages: views keep their layout, recorders and "All" get a fitting grid, pages split', () => {
  const pages = tourPages(tour([{ kind: 'view', id: 'shop' }, { kind: 'recorder', id: A }, { kind: 'view', id: 'all' }]), ctx());
  assert.deepEqual(pages.map((p) => [p.label, p.shape, p.page, p.pages]), [
    ['Shop', '4', 0, 1], ['All cameras of Front', '4', 0, 1], ['All cameras', '9', 0, 1],
  ]);
  assert.deepEqual(pages[0].tiles, [ref(B, 2), ref(A, 1), null, null]);
  const many = Array.from({ length: 20 }, (_, i) => ref(A, i + 1));
  const paged = tourPages(tour([{ kind: 'recorder', id: A }]), ctx({ allRefs: many }));
  assert.deepEqual(paged.map((p) => [p.shape, p.page, p.pages, p.tiles.filter(Boolean).length]), [['16', 0, 2, 16], ['16', 1, 2, 4]]);
});

test('tourPages: offline cameras are skipped (unless asked to keep them), empty and deleted steps too', () => {
  const isPlayable = (r) => r.nvrId !== B;
  const steps = [{ kind: 'recorder', id: B }, { kind: 'view', id: 'gone' }, { kind: 'view', id: 'shop' }];
  const pages = tourPages(tour(steps), ctx({ isPlayable }));
  assert.equal(pages.length, 1);
  assert.deepEqual(pages[0].tiles, [ref(A, 1), null, null, null]);
  assert.equal(pages[0].stepIndex, 2);
  assert.equal(tourPages(tour(steps, { skipOffline: false }), ctx({ isPlayable })).length, 2);
  assert.deepEqual(tourPages(tour([{ kind: 'recorder', id: 'cccccccc' }]), ctx()), []);
});

test('tour ids and kiosk links', () => {
  assert.equal(tourIdFor('Night Watch!', () => 0), 'night-watch-0000');
  assert.equal(tourIdFor('***', () => 0), 'tour-0000');
  const link = kioskLink({ origin: 'https://cams.example', pathname: '/nvr/' }, 'night-watch-0000');
  assert.equal(link, 'https://cams.example/nvr/?tour=night-watch-0000#/live');
  assert.equal(tourFromSearch('?tour=night-watch-0000'), 'night-watch-0000');
  assert.equal(tourFromSearch('?tour=<script>'), '');
  assert.equal(tourFromSearch(''), '');
});

/** A runner on a hand-moved clock. */
function clockRunner({ secs = 10, count = 3 } = {}) {
  let now = 0;
  const shown = [];
  let n = count;
  const runner = createTourRunner({ secs, count: () => n, onShow: (i) => shown.push(i), now: () => now });
  return { runner, shown, advance: (ms) => { now += ms; runner.tick(); }, setCount: (c) => { n = c; } };
}

test('runner: moves on after each period and wraps around', () => {
  const { runner, shown, advance } = clockRunner();
  runner.start();
  advance(9_000);
  assert.deepEqual(shown, [0]);
  assert.equal(runner.status().remainingSecs, 1);
  advance(1_000);
  advance(10_000);
  advance(10_000);
  assert.deepEqual(shown, [0, 1, 2, 0]);
  runner.previous();
  assert.deepEqual(shown.at(-1), 2);
  runner.next();
  assert.deepEqual(shown.at(-1), 0);
});

test('runner: waits while someone looks or uses the wall, and while paused', () => {
  const { runner, shown, advance } = clockRunner();
  runner.start();
  runner.noteLook();
  assert.equal(runner.status().state, 'looking');
  advance(LOOK_HOLD_MS - 1);
  assert.equal(runner.status().remainingSecs, 10);
  advance(1);
  assert.equal(runner.status().state, 'running');
  runner.noteUse();
  advance(USE_HOLD_MS - 1);
  assert.equal(runner.status().state, 'using');
  assert.deepEqual(shown, [0]);
  advance(1);
  advance(10_000);
  assert.deepEqual(shown, [0, 1], 'carries on by itself a minute after the last use');
  runner.pause();
  advance(60_000);
  assert.equal(runner.status().state, 'paused');
  assert.deepEqual(shown, [0, 1]);
  runner.noteUse();
  runner.resume();
  assert.equal(runner.status().state, 'running');
  advance(10_000);
  assert.deepEqual(shown, [0, 1, 2]);
});

test('runner: nothing to show says so and does not count down', () => {
  const { runner, shown, advance, setCount } = clockRunner();
  setCount(0);
  runner.start();
  advance(30_000);
  assert.equal(runner.status().state, 'empty');
  setCount(2);
  advance(10_000);
  assert.deepEqual(shown, [0, 1]);
});

test('tour bar text', () => {
  const m = { name: 'T', label: 'Shop', page: 1, pages: 3, position: 4, count: 9, remainingSecs: 12, state: 'running', fullScreen: false };
  assert.equal(tourBarStatus(m), 'Next in 12 s');
  assert.equal(tourBarWhere(m), 'Shop · page 2 of 3 · screen 5 of 9');
  assert.match(tourBarStatus({ ...m, state: 'paused' }), /^Paused/);
  assert.match(tourBarStatus({ ...m, state: 'looking' }), /look/);
  assert.match(tourBarStatus({ ...m, state: 'using' }), /minute/);
  assert.match(tourBarStatus({ ...m, state: 'empty' }), /No camera/);
  assert.equal(tourBarWhere({ ...m, state: 'empty', count: 0 }), '');
});

test('the wall a tour sets, and what counts as a change by hand', () => {
  const wall = { viewId: 'all', dirty: true, quality: 'main', page: 3, shape: '9', layout: 9, tiles: [], selectedSlot: 2, enlarged: null };
  const page = { shape: '4', tiles: [ref(A, 1), null, null, null] };
  const set = wallForPage(wall, page);
  assert.deepEqual(set, { ...wall, viewId: null, dirty: false, page: 0, shape: '4', layout: 4, tiles: page.tiles, selectedSlot: 0 });
  assert.equal(set.quality, 'main');
  assert.equal(editedByHand({ ...set, selectedSlot: 3, enlarged: { ref: ref(A, 1), slot: 0 } }, set), false);
  assert.equal(editedByHand({ ...set, tiles: [ref(A, 2), null, null, null] }, set), true);
  assert.equal(editedByHand({ ...set, viewId: 'shop' }, set), true);
  assert.equal(editedByHand({ ...set, shape: '9' }, set), true);
});

test('tour editor: the choices and saving a draft', () => {
  const choices = stepChoices(ctx());
  assert.deepEqual(choices.map((c) => c.label), ['All cameras', 'View: Shop', 'All cameras of Front', 'All cameras of Back']);
  const draft = { id: '', name: '  Lobby ', secs: 20, skipOffline: false, steps: [choices[1].step] };
  const made = withSavedTour([], draft);
  assert.match(made.id, /^lobby-[a-z0-9]{4}$/);
  assert.deepEqual(made.tours[0], { id: made.id, name: 'Lobby', secs: 20, skipOffline: false, steps: [{ kind: 'view', id: 'shop' }] });
  const changed = withSavedTour(made.tours, { ...made.tours[0], name: 'Hall' });
  assert.equal(changed.tours.length, 1);
  assert.equal(changed.tours[0].name, 'Hall');
  assert.match(withSavedTour([], { ...draft, name: ' ' }).error, /name/);
  assert.match(withSavedTour([], { ...draft, steps: [] }).error, /at least one/);
  const full = Array.from({ length: 20 }, (_, i) => ({ ...made.tours[0], id: `t-${i}` }));
  assert.match(withSavedTour(full, draft).error, /up to 20/);
});

test('a refused tour save names the step the server refused (§12.9 details.issues)', async () => {
  const { tourSaveError } = await import('../public/js/tours/tour-editor.js');
  const steps = [{ kind: 'view', id: 'all' }, { kind: 'recorder', id: 'gone1234' }];
  const err = Object.assign(new Error("These tours couldn't be saved. Please check them and try again."), {
    code: 'VALIDATION',
    details: { issues: [{ path: 'tours.1.steps.1', message: 'That recorder is not in this app any more.' }, { path: 'tours.1.secs', message: 'Must be 600 seconds or less.' }] },
  });
  assert.equal(tourSaveError(err, { index: 1, steps, ctx: ctx() }),
    "These tours couldn't be saved. Please check them and try again. Step 2 (a deleted view or recorder): That recorder is not in this app any more. Show each screen for: Must be 600 seconds or less.");
  assert.equal(tourSaveError(new Error('Offline.'), { index: 0, steps, ctx: ctx() }), 'Offline.');
});
