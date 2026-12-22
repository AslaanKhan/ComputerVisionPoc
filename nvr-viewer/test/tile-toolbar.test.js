// The button row on a camera tile never grows wider than the tile: what does not fit goes into
// "More", most useful buttons first (public/js/tile-toolbar.js). Only the plan is tested here; the
// real row was checked in a browser at 1920×1080 and 1366×768 with 1, 4, 9, 16 and 25 tiles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { planToolbar, MIN_WIDTH_FOR_BUTTONS } from '../public/js/tile-toolbar.js';

const ICON = 32;
const GAP = 8;
/** The live tile's buttons in row order, with grid.js's priorities (1 stays longest). */
const ROW = Object.freeze([
  { name: 'zoom in', priority: 9 }, { name: 'zoom out', priority: 10 }, { name: 'pause', priority: 4 },
  { name: 'record', priority: 5 }, { name: 'replay', priority: 3 }, { name: 'pop out', priority: 8 },
  { name: 'save picture', priority: 2 }, { name: 'open', priority: 11 }, { name: 'enlarge', priority: 1 },
].map((b) => ({ ...b, width: ICON })));

const shownNames = (plan) => ROW.filter((_, i) => plan.shown[i]).map((b) => b.name);
const rowWidth = (n) => n * ICON + Math.max(0, n - 1) * GAP;

test('every button shows, and no "More", when the row fits', () => {
  const plan = planToolbar(ROW, rowWidth(ROW.length), { moreWidth: ICON, gap: GAP });
  assert.equal(plan.more, false);
  assert.equal(plan.shown.every(Boolean), true);
});

test('a narrower tile keeps full screen, snapshot, replay and pause first; the rest go into "More"', () => {
  const plan = planToolbar(ROW, rowWidth(5), { moreWidth: ICON, gap: GAP }); // room for 4 buttons and More
  assert.equal(plan.more, true);
  assert.deepEqual(shownNames(plan), ['pause', 'replay', 'save picture', 'enlarge']);
});

test('the buttons and "More" together are never wider than the row', () => {
  for (let available = 0; available <= rowWidth(ROW.length) + 20; available += 3) {
    const plan = planToolbar(ROW, available, { moreWidth: ICON, gap: GAP, minWidth: 0 });
    const widths = [...ROW.filter((_, i) => plan.shown[i]).map((b) => b.width), ...(plan.more ? [ICON] : [])];
    const used = widths.reduce((s, w) => s + w, 0) + Math.max(0, widths.length - 1) * GAP;
    if (widths.length > 1 || !plan.more) assert.ok(used <= available, `${used} > ${available}`);
  }
});

test('a tiny tile shows only "More"', () => {
  const plan = planToolbar(ROW, MIN_WIDTH_FOR_BUTTONS - 1, { moreWidth: ICON, gap: GAP });
  assert.equal(plan.more, true);
  assert.deepEqual(shownNames(plan), []);
  const forced = planToolbar(ROW, 1000, { moreWidth: ICON, gap: GAP, minWidth: Infinity });
  assert.deepEqual(shownNames(forced), [], 'the caller can ask for only More (tile narrower than the minimum)');
});

test('priority is followed strictly, so the row does not jump between similar widths', () => {
  const items = [{ priority: 1, width: 100 }, { priority: 2, width: 100 }, { priority: 3, width: 10 }];
  const plan = planToolbar(items, 100 + GAP + ICON + GAP + 50, { moreWidth: ICON, gap: GAP, minWidth: 0 });
  assert.deepEqual(plan.shown, [true, false, false]);
});

test('equal priorities keep their order in the row; a row with no buttons needs no "More"', () => {
  const items = [{ priority: 5, width: ICON }, { priority: 5, width: ICON }, { priority: 5, width: ICON }];
  assert.deepEqual(planToolbar(items, rowWidth(3) - 1, { moreWidth: ICON, gap: GAP, minWidth: 0 }).shown, [true, false, false]);
  assert.deepEqual(planToolbar([], 500, { moreWidth: ICON, gap: GAP }), { shown: [], more: false });
});
