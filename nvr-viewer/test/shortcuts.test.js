import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyAction, describeTarget, SHORTCUT_HELP } from '../public/js/shortcuts.js';

/** A plain grid of 4 tiles on one page, tile 1 selected. */
const grid4 = Object.freeze({ pages: 1, layout: 4, enlarged: false, selectedSlot: 1 });
const press = (key, extra = {}) => ({ key, ...extra });

test('number keys pick the grid size, 0 means 16', () => {
  // Arrange
  const keys = ['1', '4', '9', '0'];

  // Act
  const actions = keys.map((k) => keyAction(press(k), grid4));

  // Assert
  assert.deepEqual(actions, [1, 4, 9, 16].map((layout) => ({ type: 'layout', layout })));
});

test('other number keys are not shortcuts', () => {
  assert.equal(keyAction(press('2'), grid4), null);
  assert.equal(keyAction(press('5'), grid4), null);
  assert.equal(keyAction(press('8'), grid4), null);
});

test('F and f toggle wall mode', () => {
  assert.deepEqual(keyAction(press('f'), grid4), { type: 'wall-mode' });
  assert.deepEqual(keyAction(press('F'), grid4), { type: 'wall-mode' });
});

test('left and right move the selection one tile', () => {
  assert.deepEqual(keyAction(press('ArrowRight'), grid4), { type: 'select', slot: 2 });
  assert.deepEqual(keyAction(press('ArrowLeft'), grid4), { type: 'select', slot: 0 });
});

test('up and down move the selection one row', () => {
  // Arrange: 3 x 3 grid, middle tile selected
  const grid9 = { pages: 1, layout: 9, enlarged: false, selectedSlot: 4 };

  // Act
  const up = keyAction(press('ArrowUp'), grid9);
  const down = keyAction(press('ArrowDown'), grid9);

  // Assert
  assert.deepEqual(up, { type: 'select', slot: 1 });
  assert.deepEqual(down, { type: 'select', slot: 7 });
});

test('on a single page the selection wraps around the grid', () => {
  assert.deepEqual(keyAction(press('ArrowRight'), { ...grid4, selectedSlot: 3 }), { type: 'select', slot: 0 });
  assert.deepEqual(keyAction(press('ArrowLeft'), { ...grid4, selectedSlot: 0 }), { type: 'select', slot: 3 });
  assert.deepEqual(keyAction(press('ArrowDown'), { ...grid4, selectedSlot: 3 }), { type: 'select', slot: 1 });
  assert.deepEqual(keyAction(press('ArrowUp'), { ...grid4, selectedSlot: 0 }), { type: 'select', slot: 2 });
});

test('moving past the edge of the grid goes to the next or previous page', () => {
  // Arrange: 2 x 2 grid, page 2 of 3
  const paged = { ...grid4, pages: 3, page: 1 };

  // Act + Assert
  assert.deepEqual(keyAction(press('ArrowRight'), { ...paged, selectedSlot: 3 }), { type: 'page', delta: 1, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowLeft'), { ...paged, selectedSlot: 0 }), { type: 'page', delta: -1, slot: 3 });
  assert.deepEqual(keyAction(press('ArrowDown'), { ...paged, selectedSlot: 3 }), { type: 'page', delta: 1, slot: 1 });
  assert.deepEqual(keyAction(press('ArrowUp'), { ...paged, selectedSlot: 0 }), { type: 'page', delta: -1, slot: 2 });
});

test('pages wrap from the last page to the first and back', () => {
  assert.deepEqual(keyAction(press('ArrowRight'), { ...grid4, pages: 3, page: 2, selectedSlot: 3 }), { type: 'page', delta: -2, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowLeft'), { ...grid4, pages: 3, page: 0, selectedSlot: 0 }), { type: 'page', delta: 2, slot: 3 });
});

test('with one camera per page, every arrow turns the page', () => {
  const single = { pages: 5, page: 2, layout: 1, enlarged: false, selectedSlot: 0 };
  assert.deepEqual(keyAction(press('ArrowRight'), single), { type: 'page', delta: 1, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowDown'), single), { type: 'page', delta: 1, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowLeft'), single), { type: 'page', delta: -1, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowUp'), single), { type: 'page', delta: -1, slot: 0 });
});

test('arrows do nothing on an enlarged camera or a lone tile', () => {
  assert.equal(keyAction(press('ArrowRight'), { ...grid4, enlarged: true, layout: 1 }), null);
  assert.equal(keyAction(press('ArrowUp'), { pages: 1, layout: 1, selectedSlot: 0 }), null);
});

test('Enter enlarges the selected tile, or goes back to the grid', () => {
  assert.deepEqual(keyAction(press('Enter'), grid4), { type: 'enlarge' });
  assert.deepEqual(keyAction(press('Enter'), { ...grid4, enlarged: true, layout: 1 }), { type: 'enlarge' });
});

test('Enter on a button or tile is left to that control', () => {
  assert.equal(keyAction(press('Enter', { onControl: true }), grid4), null);
});

test('other keys still work while a button has focus', () => {
  assert.deepEqual(keyAction(press('9', { onControl: true }), grid4), { type: 'layout', layout: 9 });
});

test('? opens the shortcut list', () => {
  assert.deepEqual(keyAction(press('?'), grid4), { type: 'help' });
});

test('Escape and unknown keys are not handled here', () => {
  assert.equal(keyAction(press('Escape'), grid4), null);
  assert.equal(keyAction(press('x'), grid4), null);
  assert.equal(keyAction(press(' '), grid4), null);
});

test('nothing fires while typing in a box', () => {
  // Arrange
  const typing = { inEditable: true };

  // Act
  const results = ['1', 'f', 'Enter', '?', 'ArrowLeft'].map((k) => keyAction(press(k, typing), grid4));

  // Assert
  assert.deepEqual(results, [null, null, null, null, null]);
});

test('nothing fires with Ctrl, Cmd or Alt held', () => {
  for (const mod of ['ctrlKey', 'metaKey', 'altKey']) {
    assert.equal(keyAction(press('1', { [mod]: true }), grid4), null, mod);
    assert.equal(keyAction(press('f', { [mod]: true }), grid4), null, mod);
    assert.equal(keyAction(press('ArrowRight', { [mod]: true }), grid4), null, mod);
  }
});

test('Shift alone does not block (needed for ?)', () => {
  assert.deepEqual(keyAction(press('?', { shiftKey: true }), grid4), { type: 'help' });
});

test('nothing fires while a dialog, a menu or Status & help is open', () => {
  for (const flag of ['dialogOpen', 'menuOpen', 'statusOpen']) {
    const context = { ...grid4, [flag]: true };
    assert.equal(keyAction(press('4'), context), null, flag);
    assert.equal(keyAction(press('?'), context), null, flag);
    assert.equal(keyAction(press('ArrowRight'), context), null, flag);
    assert.equal(keyAction(press('Enter'), context), null, flag);
  }
});

test('keys already handled elsewhere, or mid-composition, are ignored', () => {
  assert.equal(keyAction(press('1', { defaultPrevented: true }), grid4), null);
  assert.equal(keyAction(press('1', { isComposing: true }), grid4), null);
});

test('a held key repeats only for arrows', () => {
  assert.equal(keyAction(press('f', { repeat: true }), grid4), null);
  assert.equal(keyAction(press('Enter', { repeat: true }), grid4), null);
  assert.deepEqual(keyAction(press('ArrowRight', { repeat: true }), grid4), { type: 'select', slot: 2 });
});

test('bad input gives no action', () => {
  assert.equal(keyAction(null, grid4), null);
  assert.equal(keyAction({}, grid4), null);
  assert.deepEqual(keyAction(press('1')), { type: 'layout', layout: 1 });
});

test('describeTarget spots text boxes and controls', () => {
  // Arrange
  const fake = (matches, extra = {}) => ({ closest: (sel) => (matches.some((m) => sel.includes(m)) ? {} : null), ...extra });

  // Act + Assert
  assert.deepEqual(describeTarget(fake(['input'])), { inEditable: true, onControl: false });
  assert.deepEqual(describeTarget(fake(['[contenteditable]'])), { inEditable: true, onControl: false });
  assert.deepEqual(describeTarget(fake([], { isContentEditable: true })), { inEditable: true, onControl: false });
  assert.deepEqual(describeTarget(fake(['[role="button"]'])), { inEditable: false, onControl: true });
  assert.deepEqual(describeTarget(fake([])), { inEditable: false, onControl: false });
  assert.deepEqual(describeTarget(null), { inEditable: false, onControl: false });
});

test('the help list names every shortcut in plain words', () => {
  const keys = SHORTCUT_HELP.flatMap((row) => row.keys);
  for (const k of ['1', '4', '9', '0', 'F', 'Enter', 'Esc', '?']) assert.ok(keys.includes(k), k);
  const text = SHORTCUT_HELP.map((row) => row.text).join(' ');
  assert.doesNotMatch(text, /NVR|RTSP|ISAPI|channel/i);
});

test('in the 1+3 layout the arrows follow the tiles on screen', () => {
  const focus = { pages: 1, layout: 4, focus: true, enlarged: false, selectedSlot: 0 };
  assert.deepEqual(keyAction(press('ArrowDown'), focus), { type: 'select', slot: 1 });
  assert.deepEqual(keyAction(press('ArrowRight'), focus), { type: 'select', slot: 1 });
  assert.deepEqual(keyAction(press('ArrowUp'), { ...focus, selectedSlot: 2 }), { type: 'select', slot: 1 });
  // Down from the bottom small tile wraps to the top of the same column.
  assert.deepEqual(keyAction(press('ArrowDown'), { ...focus, selectedSlot: 3 }), { type: 'select', slot: 1 });
  assert.deepEqual(keyAction(press('ArrowLeft'), { ...focus, selectedSlot: 2 }), { type: 'select', slot: 1 });
});

test('arrows follow a drawn layout and turn the page past its edge', () => {
  // A wide tile on top, two small ones under it.
  const shape = { cols: 2, rows: 2, cells: [{ x: 0, y: 0, w: 2, h: 1 }, { x: 0, y: 1, w: 1, h: 1 }, { x: 1, y: 1, w: 1, h: 1 }] };
  const at = { pages: 2, page: 0, layout: 3, shape, enlarged: false, selectedSlot: 2 };
  assert.deepEqual(keyAction(press('ArrowUp'), at), { type: 'select', slot: 0 });
  assert.deepEqual(keyAction(press('ArrowLeft'), at), { type: 'select', slot: 1 });
  assert.deepEqual(keyAction(press('ArrowDown'), at), { type: 'page', delta: 1, slot: 0 });
  assert.deepEqual(keyAction(press('ArrowRight'), at), { type: 'page', delta: 1, slot: 0 });
});

test('P pauses or plays the selected camera, in either case', () => {
  // Arrange
  const keys = ['p', 'P'];

  // Act
  const actions = keys.map((k) => keyAction(press(k), grid4));

  // Assert
  assert.deepEqual(actions, [{ type: 'pause' }, { type: 'pause' }]);
});

test('P does nothing while a camera is enlarged, because an enlarged camera always plays', () => {
  assert.equal(keyAction(press('p'), { ...grid4, enlarged: true }), null);
});

test('P is not taken while typing or with a modifier held', () => {
  assert.equal(keyAction(press('p', { inEditable: true }), grid4), null);
  assert.equal(keyAction(press('p', { ctrlKey: true }), grid4), null);
});

test('the shortcut list explains P', () => {
  assert.ok(SHORTCUT_HELP.some((row) => row.keys.includes('P') && /pause/i.test(row.text)));
});
