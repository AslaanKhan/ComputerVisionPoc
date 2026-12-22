import { test, mock, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { createTours } from '../public/js/tours/tours.js';

const A = 'aaaaaaaa';
const ref = (cameraNo) => ({ nvrId: A, cameraNo });
const TOUR = { id: 't-1', name: 'Night', secs: 10, skipOffline: true, steps: [{ kind: 'recorder', id: A }, { kind: 'view', id: 'shop' }] };
const BEFORE = Object.freeze({ viewId: 'all', dirty: false, quality: 'sub', page: 0, shape: '4', layout: 4, tiles: [], selectedSlot: 0, enlarged: null });

let uninstall;
let setup;
beforeEach(() => {
  uninstall = installFakeDom();
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000_000 });
  globalThis.fetch = async (url, opts = {}) => ({
    status: 200,
    json: async () => ({ success: true, data: { tours: opts.method === 'PUT' ? JSON.parse(opts.body).tours : [TOUR] } }),
  });
  const host = new FakeElement('div');
  const calls = { full: [], live: 0, messages: [], changes: 0 };
  let wall = BEFORE;
  const tours = createTours({
    host,
    getState: () => ({ wall }),
    setWall: (next) => { wall = next; },
    context: () => ({
      views: [{ id: 'shop', name: 'Shop', shape: '1', tiles: [ref(3)] }],
      nvrs: [{ id: A, name: 'Front' }],
      allRefs: [ref(1), ref(2), ref(3)],
      isPlayable: (r) => r.cameraNo !== 2,
    }),
    fullScreen: { isOn: () => calls.full.at(-1) === true, toggle: (on) => calls.full.push(on) },
    goLive: () => { calls.live += 1; },
    showMessage: (kind, text) => calls.messages.push(text),
    onChange: () => { calls.changes += 1; },
  });
  setup = { host, calls, tours, wall: () => wall, setWallByHand: (next) => { wall = next; } };
});
afterEach(() => {
  mock.timers.reset();
  uninstall();
  delete globalThis.fetch;
});

test('a tour shows each screen in turn, skipping offline cameras, and Stop puts the wall back', async () => {
  const { tours, wall, calls } = setup;
  await tours.load();
  tours.start('t-1');
  assert.equal(tours.isRunning(), true);
  assert.equal(tours.label(), 'Tour: Night');
  assert.equal(calls.live, 1);
  assert.deepEqual(wall().tiles, [ref(1), ref(3), null, null]); // camera 2 is offline
  assert.equal(wall().viewId, null);
  mock.timers.tick(10_000);
  assert.deepEqual(wall().tiles, [ref(3)]);
  assert.equal(wall().shape, '1');
  mock.timers.tick(10_000);
  assert.deepEqual(wall().tiles, [ref(1), ref(3), null, null]);
  tours.stop();
  assert.equal(tours.isRunning(), false);
  assert.equal(wall(), BEFORE);
});

test('a change by hand ends the tour and keeps the change; a replay or an enlarged camera holds it', async () => {
  const { tours, wall, host, setWallByHand } = setup;
  await tours.load();
  tours.start('t-1');
  const replaying = new FakeElement('div');
  replaying.className = 'tile replaying';
  host.append(replaying);
  mock.timers.tick(30_000);
  assert.deepEqual(wall().tiles, [ref(1), ref(3), null, null], 'held while a replay plays');
  replaying.remove();
  setWallByHand({ ...wall(), enlarged: { ref: ref(1), slot: 0 } });
  tours.check();
  assert.equal(tours.isRunning(), true, 'enlarging is not a change');
  const edited = { ...wall(), enlarged: null, tiles: [ref(2), ref(3), null, null] };
  setWallByHand(edited);
  tours.check();
  assert.equal(tours.isRunning(), false);
  assert.equal(wall(), edited);
});

test('the View menu lists tours; a wall-screen link starts one full screen', async () => {
  const { tours, calls } = setup;
  await tours.load();
  const labels = () => tours.menuItems().map((i) => i.heading ?? i.label);
  assert.deepEqual(labels(), ['Tours', 'Night', 'New tour or change one…']);
  tours.startFromLink('?tour=t-1');
  assert.equal(tours.isRunning(), true);
  assert.deepEqual(calls.full, [true]);
  assert.deepEqual(labels(), ['Tours', 'Night', 'Stop the tour', 'New tour or change one…']);
  tours.stop();
  tours.startFromLink('?tour=gone-1');
  assert.equal(tours.isRunning(), false);
  assert.match(calls.messages[0], /does not exist/);
});

test('tours that cannot be read say so in the menu', async () => {
  globalThis.fetch = async () => { throw new Error('offline'); };
  await setup.tours.load();
  assert.deepEqual(setup.tours.menuItems().map((i) => i.heading ?? i.label), ['Tours', 'Tours are not available']);
});
