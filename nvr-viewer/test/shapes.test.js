import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EDIT_UNITS, MAX_SHAPE_TILES, PRESET_IDS, choiceLabel, edgeSlot, normalizeShape, legacyChoice, mainSlot, neighbour, resolveShape, sameChoice,
  sanitizeShape, shapeCount, toEditable, withCell, withNewCell, withoutCell,
} from '../public/js/shapes.js';

const custom = (cells, cols = 12, rows = 12) => ({ cols, rows, cells: cells.map(([x, y, w, h]) => ({ x, y, w, h })) });

test('every preset resolves to non-overlapping tiles inside its grid', () => {
  for (const id of PRESET_IDS) {
    const shape = resolveShape(id);
    assert.ok(shape, id);
    assert.equal(sanitizeShape({ cols: shape.cols, rows: shape.rows, cells: shape.cells }), id, `${id} is valid and normalises to itself`);
  }
  assert.deepEqual(PRESET_IDS.map(shapeCount), [1, 4, 9, 16, 3, 4, 6, 8]);
});

test('legacyChoice maps the old grid size and "one big camera" flag', () => {
  assert.equal(legacyChoice(9, false), '9');
  assert.equal(legacyChoice(4, true), '1+3');
  assert.equal(legacyChoice(9, true), '9', 'the big-camera flag only ever applied to 4 tiles');
  assert.equal(legacyChoice(5, false), null);
});

test('sanitizeShape accepts a custom layout and refuses broken ones', () => {
  // Arrange
  const good = custom([[0, 0, 8, 8], [8, 0, 4, 4], [8, 4, 4, 4], [0, 8, 12, 4]]);

  // Act / Assert
  assert.deepEqual(sanitizeShape(good), good);
  assert.equal(sanitizeShape(custom([[0, 0, 8, 8], [4, 4, 8, 8]])), null, 'overlapping tiles');
  assert.equal(sanitizeShape(custom([[6, 6, 8, 8]])), null, 'outside the grid');
  assert.equal(sanitizeShape(custom([[0, 0, 0, 2]])), null, 'zero width');
  assert.equal(sanitizeShape(custom([[0.5, 0, 2, 2]])), null, 'not whole units');
  assert.equal(sanitizeShape(custom([[0, 0, 1, 1]], 13, 12)), null, 'grid too large');
  assert.equal(sanitizeShape(custom([])), null, 'no tiles');
  assert.equal(sanitizeShape('2+2'), null, 'unknown preset');
  assert.equal(sanitizeShape({ cols: 12 }), null);
  const many = custom(Array.from({ length: MAX_SHAPE_TILES + 1 }, (_, i) => [i % 12, Math.floor(i / 12), 1, 1]));
  assert.equal(sanitizeShape(many), null, 'too many tiles');
});

test('toEditable scales a preset onto the editing grid, keeping its proportions', () => {
  const big = toEditable('1+3');

  assert.equal(big.cols, 12);
  assert.equal(big.rows, 9);
  assert.deepEqual(big.cells[0], { x: 0, y: 0, w: 9, h: 9 });
  assert.equal(toEditable('4').cols, 12);
  assert.deepEqual(toEditable(custom([[0, 0, 12, 12]])), custom([[0, 0, 12, 12]]));
});

test('withCell moves or resizes a tile, but never over another or out of the grid', () => {
  // Arrange
  const shape = custom([[0, 0, 6, 6], [6, 0, 6, 6]]);

  // Act
  const moved = withCell(shape, 0, { x: 0, y: 6, w: 6, h: 6 });
  const overlap = withCell(shape, 0, { x: 3, y: 0, w: 6, h: 6 });
  const outside = withCell(shape, 1, { x: 8, y: 0, w: 6, h: 6 });

  // Assert
  assert.deepEqual(moved.cells[0], { x: 0, y: 6, w: 6, h: 6 });
  assert.deepEqual(shape.cells[0], { x: 0, y: 0, w: 6, h: 6 }, 'the original is unchanged');
  assert.equal(overlap, null);
  assert.equal(outside, null);
});

test('withNewCell puts a tile in the first free space, smaller when space is tight', () => {
  const half = custom([[0, 0, 12, 6]]);
  const added = withNewCell(half);
  assert.deepEqual(added.shape.cells[1], { x: 0, y: 6, w: 4, h: 4 });
  assert.equal(added.index, 1);

  const nearlyFull = custom([[0, 0, 12, 11], [0, 11, 11, 1]]);
  assert.deepEqual(withNewCell(nearlyFull).shape.cells[2], { x: 11, y: 11, w: 1, h: 1 });
  assert.equal(withNewCell(custom([[0, 0, 12, 12]])), null, 'no room');
});

test('withoutCell removes a tile but keeps at least one', () => {
  const shape = custom([[0, 0, 6, 6], [6, 0, 6, 6]]);
  assert.equal(withoutCell(shape, 0).cells.length, 1);
  assert.equal(withoutCell(withoutCell(shape, 0), 0), null);
});

test('neighbour steps along the tiles and finds the nearest tile above or below', () => {
  // 1+3: big tile 0 on the left, 1-3 stacked on the right.
  assert.equal(neighbour('1+3', 0, 'ArrowRight'), 1);
  assert.equal(neighbour('1+3', 3, 'ArrowRight'), null, 'past the last tile: next page');
  assert.equal(neighbour('1+3', 2, 'ArrowUp'), 1);
  assert.equal(neighbour('1+3', 1, 'ArrowUp'), null);
  assert.equal(neighbour('9', 4, 'ArrowDown'), 7);
  assert.equal(neighbour('9', 4, 'ArrowUp'), 1);
  assert.equal(neighbour('1+5', 0, 'ArrowDown'), 3, 'below the big tile, the nearest small one');
});

test('mainSlot names the one biggest tile, or none when all are equal', () => {
  assert.equal(mainSlot('1+5'), 0);
  assert.equal(mainSlot('9'), -1);
  assert.equal(mainSlot(custom([[0, 0, 4, 4], [4, 0, 8, 8]])), 1);
});

test('choiceLabel and sameChoice', () => {
  assert.equal(choiceLabel('16'), '4 × 4');
  assert.equal(choiceLabel('1+2'), '1 big + 2');
  assert.equal(choiceLabel(custom([[0, 0, 6, 6], [6, 0, 6, 6]])), 'Custom, 2 cameras');
  assert.ok(sameChoice(custom([[0, 0, 6, 6]]), custom([[0, 0, 6, 6]])));
  assert.ok(!sameChoice('4', '1+3'));
  assert.equal(EDIT_UNITS, 12);
});

test('edgeSlot wraps an arrow past the edge to the far side, in the same column', () => {
  assert.equal(edgeSlot('4', 3, 'ArrowDown'), 1);
  assert.equal(edgeSlot('4', 0, 'ArrowUp'), 2);
  assert.equal(edgeSlot('4', 3, 'ArrowRight'), 0);
  assert.equal(edgeSlot('4', 0, 'ArrowLeft'), 3);
  assert.equal(edgeSlot('1+3', 0, 'ArrowDown'), 1, 'from the big tile, the top small one');
  assert.equal(edgeSlot('1+3', 3, 'ArrowDown'), 1);
  assert.equal(edgeSlot('1', 0, 'ArrowDown'), 0);
});

test('normalizeShape crops empty edges, merges units and finds presets', () => {
  assert.equal(normalizeShape(toEditable('4')), '4');
  assert.equal(normalizeShape(toEditable('1+3')), '1+3');
  // Two wide tiles side by side, drawn in the top third of the editing grid.
  const drawn = { cols: 12, rows: 12, cells: [{ x: 0, y: 0, w: 6, h: 3 }, { x: 6, y: 0, w: 6, h: 3 }] };
  assert.deepEqual(normalizeShape(drawn), { cols: 4, rows: 1, cells: [{ x: 0, y: 0, w: 2, h: 1 }, { x: 2, y: 0, w: 2, h: 1 }] });
  // A gap between tiles is kept.
  const gap = { cols: 12, rows: 12, cells: [{ x: 3, y: 3, w: 3, h: 3 }, { x: 9, y: 3, w: 3, h: 3 }] };
  assert.deepEqual(normalizeShape(gap), { cols: 3, rows: 1, cells: [{ x: 0, y: 0, w: 1, h: 1 }, { x: 2, y: 0, w: 1, h: 1 }] });
  assert.equal(normalizeShape({ cols: 2, rows: 2, cells: [] }), null);
});
