import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoLayout, allCameraRefs, fitTiles, placeRef, sanitizeTiles, isMixed, viewIdFor, pageOf } from '../public/js/wall.js';
import { shownWall, withPlaced, withLayout, withPage, withView, withExpand, withSwap, withOnly, withFocused, hasUnsavedArrangement } from '../public/js/wall-state.js';
import { createFleetPoller, recorderStatus } from '../public/js/health.js';

const A = 'aaaaaaaa', B = 'bbbbbbbb';
const cams = { [A]: [{ cameraNo: 2 }, { cameraNo: 1 }, { cameraNo: 3 }], [B]: [{ cameraNo: 1 }, { cameraNo: 2 }] };
const nvrs = [{ id: A }, { id: B }];
const refs = allCameraRefs(nvrs, cams);
const base = { viewId: 'all', dirty: false, allLayout: null, page: 0, layout: 4, tiles: [], quality: 'sub', selectedSlot: 0, enlarged: null };

test('auto layout picks the smallest grid', () => {
  assert.deepEqual([0, 1, 2, 4, 5, 9, 10, 16, 17, 40].map(autoLayout), [4, 1, 4, 4, 9, 9, 16, 16, 16, 16]);
});
test('all refs: recorder order then camera number', () => {
  assert.deepEqual(refs.map((r) => r.nvrId[0] + r.cameraNo), ['a1', 'a2', 'a3', 'b1', 'b2']);
});
test('all view: 5 cameras -> 9 grid, mixed', () => {
  const s = shownWall(base, refs);
  assert.equal(s.layout, 9); assert.equal(s.pages, 1); assert.equal(s.tiles.filter(Boolean).length, 5);
  assert.ok(isMixed(s.tiles));
});
test('all view with 4 layout pages', () => {
  const w = withLayout(base, refs, 4);
  let s = shownWall(w, refs);
  assert.equal(s.pages, 2); assert.equal(s.tiles[3].nvrId, B);
  s = shownWall(withPage(w, refs, 1), refs);
  assert.equal(s.page, 1); assert.deepEqual(s.tiles, [{ nvrId: B, cameraNo: 2 }, null, null, null]);
  s = shownWall(withPage(withPage(w, refs, 1), refs, 5), refs);
  assert.equal(s.page, 1);
});
test('placing in all view makes an unsaved arrangement and removes duplicates', () => {
  const w = withPlaced(base, refs, { nvrId: B, cameraNo: 2 }, 0);
  assert.equal(w.viewId, null);
  const s = shownWall(w, refs);
  assert.deepEqual(s.tiles[0], { nvrId: B, cameraNo: 2 });
  assert.equal(s.tiles.filter((t) => t && t.nvrId === B && t.cameraNo === 2).length, 1);
});
test('saved view becomes dirty on change; switching back clears', () => {
  const saved = [{ id: 'front-1234', layout: 4, tiles: [{ nvrId: A, cameraNo: 1 }, null, { nvrId: 'cccccccc', cameraNo: 1 }, null] }];
  let w = withView(base, 'front-1234', saved);
  assert.equal(w.viewId, 'front-1234'); assert.equal(w.dirty, false);
  w = withSwap(w, refs, 0, 1);
  assert.equal(w.dirty, true);
  assert.deepEqual(shownWall(w, refs).tiles[1], { nvrId: A, cameraNo: 1 });
  w = withView(w, 'all', saved);
  assert.equal(w.viewId, 'all'); assert.equal(w.dirty, false);
});
test('layout change in custom fills with unused cameras', () => {
  const w = withLayout({ ...base, viewId: null, layout: 1, tiles: [{ nvrId: B, cameraNo: 1 }] }, refs, 4);
  assert.deepEqual(w.tiles.map((t) => t.nvrId[0] + t.cameraNo), ['b1', 'a1', 'a2', 'a3']);
});
test('expand and back', () => {
  const w = withExpand(base, refs, 3);
  const s = shownWall(w, refs);
  assert.equal(s.layout, 1); assert.equal(s.quality, 'main'); assert.deepEqual(s.tiles[0], { nvrId: B, cameraNo: 1 });
  const back = withExpand(w, refs, 0);
  assert.equal(back.enlarged, null); assert.equal(back.selectedSlot, 3);
});
test('withOnly shows one recorder', () => {
  const w = withOnly(base, refs.filter((r) => r.nvrId === B));
  assert.equal(w.layout, 4); assert.equal(shownWall(w, refs).tiles.filter(Boolean).length, 2);
});
test('sanitize drops junk', () => {
  assert.deepEqual(sanitizeTiles([{ nvrId: 'zz', cameraNo: 1 }, { nvrId: A, cameraNo: '3' }, 5], 4), [null, { nvrId: A, cameraNo: 3 }, null, null]);
});
test('view id', () => { assert.match(viewIdFor('Front Door!!', () => 0.5), /^front-door-[a-z0-9]{4}$/); assert.match(viewIdFor('???'), /^view-/); });
test('recorderStatus', () => {
  assert.equal(recorderStatus({ status: 'online' }, { total: 3, offline: 1 }).label, 'Online · 2/3 cameras');
  assert.equal(recorderStatus({ status: 'online' }, { total: 3, offline: 1 }).tone, 'warn');
  assert.equal(recorderStatus({ status: 'offline' }, null).tone, 'offline');
  assert.equal(recorderStatus({ status: 'checking' }, null).tone, 'checking');
});
test('recorderStatus keeps single-camera entries short', () => {
  assert.equal(recorderStatus({ status: 'online' }, { total: 1, offline: 0 }).label, 'Online');
  const down = recorderStatus({ status: 'online' }, { total: 1, offline: 1 });
  assert.equal(down.label, 'Online · no video');
  assert.equal(down.tone, 'warn');
  assert.equal(recorderStatus({ status: 'checking' }, { total: 1, offline: 0 }).label, 'Checking…');
});

function fakeClock() {
  let t = 0; const timers = new Map(); let next = 1;
  return { now: () => t, schedule: (fn, ms) => { const id = next++; timers.set(id, { fn, at: t + ms }); return id; }, cancel: (id) => timers.delete(id),
    async advance(ms) { t += ms; for (const [id, tm] of [...timers]) if (tm.at <= t) { timers.delete(id); tm.fn(); await new Promise((r) => setImmediate(r)); } },
    pending: () => timers.size };
}
const settle = () => new Promise((r) => setImmediate(r));
test('fleet poller is sequential, faster for wall recorders, pauses on auth', async () => {
  const c = fakeClock(); const asked = []; let inflight = 0, maxInflight = 0;
  const p = createFleetPoller({
    check: async (id) => { inflight++; maxInflight = Math.max(maxInflight, inflight); asked.push(id); await settle(); inflight--; return { status: id === 'x' ? 'auth' : 'online' }; },
    onResult: () => {}, intervalFor: (id) => (id === A ? 15000 : 30000), schedule: c.schedule, cancel: c.cancel, now: c.now,
  });
  p.setTargets([A, B, 'x']);
  for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual(asked, [A, B, 'x']); assert.equal(maxInflight, 1);
  assert.ok(p.isPaused('x'));
  await c.advance(15000); for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(asked.slice(3), [A]);
  await c.advance(15000); for (let i = 0; i < 6; i++) await settle();
  assert.equal(asked.filter((i) => i === 'x').length, 1);
  p.checkNow('x'); for (let i = 0; i < 4; i++) await settle();
  assert.equal(asked.filter((i) => i === 'x').length, 2);
  p.stop();
});

test('1+3 layout: only a 4-tile wall can have one big camera', () => {
  // Arrange
  const custom = { ...base, viewId: null, layout: 4, tiles: [null, null, null, null] };

  // Act
  const wide = withLayout(custom, refs, 4, true);
  const nine = withLayout(custom, refs, 9, true);
  const back = withLayout(wide, refs, 4);

  // Assert
  assert.equal(shownWall(wide, refs).focus, true);
  assert.equal(shownWall(nine, refs).focus, false);
  assert.equal(shownWall(back, refs).focus, false);
});

test('1+3 layout works in All cameras and is dropped when enlarging or going back to All cameras', () => {
  const all = withLayout(base, refs, 4, true);
  assert.equal(shownWall(all, refs).focus, true);
  assert.equal(shownWall(withExpand(all, refs, 0), refs).focus, false);
  assert.equal(shownWall(withView(all, 'all', []), refs).focus, false);
});

test('a saved 1+3 view opens with one big camera', () => {
  const saved = [{ id: 'gate', name: 'Gate', layout: 4, focus: true, tiles: [refs[0], null, null, null] }];
  assert.equal(shownWall(withView(base, 'gate', saved), refs).focus, true);
});

// ---- Arrangements and saved views page like "All cameras" ----
const C = 'cccccccc';
const many = Array.from({ length: 20 }, (_, i) => ({ nvrId: C, cameraNo: i + 1 }));
const label = (t) => (t ? `${t.nvrId[0]}${t.cameraNo}` : '-');

test('placing a camera in All cameras keeps every camera, so the arrangement still has pages', () => {
  // Arrange: 20 cameras on a 4-grid, looking at page 2
  const all = { ...base, allLayout: 4, page: 1 };

  // Act: put camera 1 on the second tile of page 2
  const w = withPlaced(all, many, many[0], 1);
  const s = shownWall(w, many);

  // Assert
  assert.equal(w.viewId, null);
  assert.equal(s.pages, 5);
  assert.equal(s.page, 1);
  assert.deepEqual(s.tiles.map(label), ['c5', 'c1', 'c7', 'c8']);
  assert.equal(w.tiles.filter(Boolean).length, 20, 'no camera is lost');
});

test('placing a camera that sits on another page swaps the two, so no tile is left empty', () => {
  const w = withPlaced({ ...base, allLayout: 4, page: 1 }, many, many[0], 1);
  // Camera 6, which was on that tile, now has camera 1's old place on page 1.
  assert.deepEqual(pageOf(w.tiles, 4, 0).map(label), ['c6', 'c2', 'c3', 'c4']);
});

test('an arrangement pages forward and back, and stops at its ends', () => {
  const w = { ...base, viewId: null, layout: 9, page: 0, tiles: many };
  assert.equal(shownWall(w, refs).pages, 3);
  const last = withPage(withPage(withPage(w, refs, 1), refs, 1), refs, 1);
  const s = shownWall(last, refs);
  assert.equal(s.page, 2);
  assert.deepEqual(s.tiles.map(label), ['c19', 'c20', '-', '-', '-', '-', '-', '-', '-']);
  assert.equal(shownWall(withPage(w, refs, -1), refs).page, 0);
});

test('a smaller grid in an arrangement pages its cameras instead of dropping them', () => {
  // Arrange: 16-grid, all 20 cameras arranged, page 2 shows cameras 17-20
  const w = { ...base, viewId: null, layout: 16, page: 1, tiles: many };

  // Act
  const small = withLayout(w, refs, 4);
  const big = withLayout(small, refs, 16);

  // Assert: the first camera that was showing stays on screen, nothing is dropped
  assert.deepEqual(shownWall(small, refs).tiles.map(label), ['c17', 'c18', 'c19', 'c20']);
  assert.equal(shownWall(small, refs).pages, 5);
  assert.equal(big.tiles.filter(Boolean).length, 20);
  assert.equal(shownWall(big, refs).page, 1);
});

test('swapping tiles on page 2 of an arrangement swaps those cameras only', () => {
  const w = withSwap({ ...base, viewId: null, layout: 4, page: 1, tiles: many }, refs, 0, 3);
  assert.deepEqual(shownWall(w, refs).tiles.map(label), ['c8', 'c6', 'c7', 'c5']);
  assert.deepEqual(pageOf(w.tiles, 4, 0).map(label), ['c1', 'c2', 'c3', 'c4']);
});

test('"Show only these cameras" keeps every camera of a big recorder, on pages', () => {
  const w = withOnly(base, many);
  const s = shownWall(w, refs);
  assert.equal(s.layout, 16);
  assert.equal(s.pages, 2);
  assert.equal(w.tiles.filter(Boolean).length, 20);
});

test('a saved view with more cameras than tiles opens on its first page', () => {
  const saved = [{ id: 'office-1234', layout: 4, tiles: many.slice(0, 6) }];
  const w = withView({ ...base, page: 3 }, 'office-1234', saved);
  const s = shownWall(w, refs);
  assert.equal(s.page, 0);
  assert.equal(s.pages, 2);
  assert.deepEqual(s.list.map(label), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
});

test('sanitizeTiles keeps a list longer than the grid, drops empty tiles after the last camera, and caps the size', () => {
  assert.deepEqual(sanitizeTiles([...many.slice(0, 6), null, null], 4).map(label), ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']);
  assert.deepEqual(sanitizeTiles([many[0], null, null, null, null, null], 4).map(label), ['c1', '-', '-', '-']);
  assert.equal(sanitizeTiles(Array(300).fill(many[0]), 4).length, 256);
});
test('withFocused enlarges any camera (from a phone link) and Back returns to the wall as it was', () => {
  // Arrange
  const wall = { ...base, selectedSlot: 2 };
  const ref = { nvrId: B, cameraNo: 1 };

  // Act
  const w = withFocused(wall, ref);
  const back = withExpand(w, refs, 0);

  // Assert
  assert.deepEqual(shownWall(w, refs).tiles, [ref]);
  assert.equal(back.enlarged, null);
  assert.equal(back.selectedSlot, 2);
  assert.deepEqual(back.tiles, wall.tiles);
  assert.equal(withFocused(wall, null), wall);
});
test('hasUnsavedArrangement: true for a hand-made wall or a changed saved view, false otherwise', () => {
  const cams = [{ nvrId: B, cameraNo: 1 }, null];
  assert.equal(hasUnsavedArrangement({ ...base, viewId: 'all' }), false);
  assert.equal(hasUnsavedArrangement({ ...base, viewId: 'front-1234', dirty: false, tiles: cams }), false);
  assert.equal(hasUnsavedArrangement({ ...base, viewId: 'front-1234', dirty: true, tiles: cams }), true);
  assert.equal(hasUnsavedArrangement({ ...base, viewId: null, tiles: cams }), true);
  assert.equal(hasUnsavedArrangement({ ...base, viewId: null, tiles: [null, null] }), false, 'an empty wall loses nothing');
  assert.equal(hasUnsavedArrangement(withExpand({ ...base, viewId: null, tiles: cams }, refs, 0)), true, 'enlarged: the wall behind counts');
});
