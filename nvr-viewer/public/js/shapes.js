/**
 * Wall layouts ("shapes"): where each tile of a page sits. Pure, no DOM, shared with the server.
 *
 * A shape is a grid of `cols` × `rows` units, each unit 16:9, and a list of tiles (`cells`), each
 * covering a whole number of units. The order of `cells` is the order cameras fill a page.
 * A layout choice is either a preset id ("4", "1+3", …) or a custom shape drawn in the editor.
 *
 * @typedef {{ x: number, y: number, w: number, h: number }} Cell
 * @typedef {{ cols: number, rows: number, cells: readonly Cell[] }} Shape
 * @typedef {string | Shape} LayoutChoice
 */

/** Units across the editing grid: a tile can be moved and sized in twelfths of the wall. */
export const EDIT_UNITS = 12;
/** Most tiles a custom layout may have (each is a live video). */
export const MAX_SHAPE_TILES = 25;

const cell = (x, y, w = 1, h = 1) => Object.freeze({ x, y, w, h });
const shapeOf = (cols, rows, cells) => Object.freeze({ cols, rows, cells: Object.freeze(cells) });
const squareGrid = (n) => shapeOf(n, n, Array.from({ length: n * n }, (_, i) => cell(i % n, Math.floor(i / n))));

/** Built-in layouts, in menu order. */
export const PRESETS = Object.freeze({
  1: squareGrid(1),
  4: squareGrid(2),
  9: squareGrid(3),
  16: squareGrid(4),
  '1+2': shapeOf(3, 2, [cell(0, 0, 2, 2), cell(2, 0), cell(2, 1)]),
  '1+3': shapeOf(4, 3, [cell(0, 0, 3, 3), cell(3, 0), cell(3, 1), cell(3, 2)]),
  '1+5': shapeOf(3, 3, [cell(0, 0, 2, 2), cell(2, 0), cell(2, 1), cell(0, 2), cell(1, 2), cell(2, 2)]),
  '1+7': shapeOf(4, 4, [cell(0, 0, 3, 3), cell(3, 0), cell(3, 1), cell(3, 2), cell(0, 3), cell(1, 3), cell(2, 3), cell(3, 3)]),
});
export const PRESET_IDS = Object.freeze(['1', '4', '9', '16', '1+2', '1+3', '1+5', '1+7']);
const PRESET_NAMES = Object.freeze({
  1: 'One camera', 4: '2 × 2', 9: '3 × 3', 16: '4 × 4',
  '1+2': '1 big + 2', '1+3': '1 big + 3', '1+5': '1 big + 5', '1+7': '1 big + 7',
});

const isPreset = (choice) => typeof choice === 'string' && PRESET_IDS.includes(choice);

/** @param {LayoutChoice|null|undefined} choice @returns {Shape|null} */
export function resolveShape(choice) {
  if (isPreset(choice)) return PRESETS[choice];
  return choice && typeof choice === 'object' && Array.isArray(choice.cells) ? choice : null;
}

/** Tiles per page. @param {LayoutChoice|null|undefined} choice @returns {number} */
export const shapeCount = (choice) => resolveShape(choice)?.cells.length ?? 0;

/** Whether a layout was drawn by hand. @param {LayoutChoice|null|undefined} choice */
export const isCustom = (choice) => !isPreset(choice) && resolveShape(choice) !== null;

/**
 * The choice that matches the older "grid size + one big camera" settings.
 * @param {number} layout @param {boolean} focus @returns {string|null}
 */
export function legacyChoice(layout, focus) {
  if (layout === 4 && focus) return '1+3';
  return isPreset(String(layout)) && [1, 4, 9, 16].includes(layout) ? String(layout) : null;
}

const isUnit = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
const overlap = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
const fits = (c, cols, rows) => isUnit(c.x, 0, cols - 1) && isUnit(c.y, 0, rows - 1)
  && isUnit(c.w, 1, cols - c.x) && isUnit(c.h, 1, rows - c.y);

/** Whether a cell can sit at index `index` of the shape: inside the grid and over no other tile. */
function canPlace(shape, index, c) {
  return fits(c, shape.cols, shape.rows) && shape.cells.every((other, i) => i === index || !overlap(other, c));
}

/**
 * Checks a layout read from storage, the server or the editor.
 * @param {unknown} raw
 * @returns {LayoutChoice|null} a preset id (a drawn layout equal to a preset becomes that preset), a frozen
 *   custom shape, or null when it is not a usable layout
 */
export function sanitizeShape(raw) {
  if (typeof raw === 'string') return isPreset(raw) ? raw : null;
  if (!raw || typeof raw !== 'object') return null;
  const { cols, rows, cells } = /** @type {any} */ (raw);
  if (!isUnit(cols, 1, EDIT_UNITS) || !isUnit(rows, 1, EDIT_UNITS) || !Array.isArray(cells)) return null;
  if (cells.length < 1 || cells.length > MAX_SHAPE_TILES) return null;
  const clean = cells.map((c) => cell(c?.x, c?.y, c?.w, c?.h));
  const shape = shapeOf(cols, rows, clean);
  if (!clean.every((c, i) => canPlace(shape, i, c))) return null;
  return PRESET_IDS.find((id) => sameChoice(PRESETS[id], shape)) ?? shape;
}

/** @param {LayoutChoice|null} a @param {LayoutChoice|null} b @returns {boolean} */
export function sameChoice(a, b) {
  const sa = resolveShape(a);
  const sb = resolveShape(b);
  if (!sa || !sb) return a === b;
  return sa.cols === sb.cols && sa.rows === sb.rows && sa.cells.length === sb.cells.length
    && sa.cells.every((c, i) => c.x === sb.cells[i].x && c.y === sb.cells[i].y && c.w === sb.cells[i].w && c.h === sb.cells[i].h);
}

/** A short name for menus and the toolbar. @param {LayoutChoice} choice @returns {string} */
export function choiceLabel(choice) {
  if (isPreset(choice)) return PRESET_NAMES[choice];
  const n = shapeCount(choice);
  return `Custom, ${n} camera${n === 1 ? '' : 's'}`;
}

/**
 * The layout on the editing grid (up to EDIT_UNITS units a side), with the same proportions.
 * @param {LayoutChoice} choice @returns {Shape}
 */
export function toEditable(choice) {
  const shape = resolveShape(choice) ?? PRESETS[4];
  const k = Math.max(1, Math.floor(EDIT_UNITS / Math.max(shape.cols, shape.rows)));
  return shapeOf(shape.cols * k, shape.rows * k, shape.cells.map((c) => cell(c.x * k, c.y * k, c.w * k, c.h * k)));
}

/**
 * The shape with one tile moved or resized, or null when it would leave the grid or cover another tile.
 * @param {Shape} shape @param {number} index @param {Cell} next @returns {Shape|null}
 */
export function withCell(shape, index, next) {
  const c = cell(next.x, next.y, next.w, next.h);
  if (!shape.cells[index] || !canPlace(shape, index, c)) return null;
  return shapeOf(shape.cols, shape.rows, shape.cells.map((old, i) => (i === index ? c : old)));
}

/**
 * The shape with one more tile, in the first free space: as big as fits, up to a third of the grid.
 * @param {Shape} shape @returns {{ shape: Shape, index: number }|null} null when full
 */
export function withNewCell(shape) {
  if (shape.cells.length >= MAX_SHAPE_TILES) return null;
  const index = shape.cells.length;
  for (let size = Math.max(1, Math.floor(Math.min(shape.cols, shape.rows) / 3)); size >= 1; size -= 1) {
    for (let y = 0; y + size <= shape.rows; y += 1) {
      for (let x = 0; x + size <= shape.cols; x += 1) {
        const c = cell(x, y, size, size);
        if (canPlace(shape, index, c)) return { shape: shapeOf(shape.cols, shape.rows, [...shape.cells, c]), index };
      }
    }
  }
  return null;
}

/** The shape without one tile; null for the last one. @param {Shape} shape @param {number} index */
export function withoutCell(shape, index) {
  if (shape.cells.length <= 1 || !shape.cells[index]) return null;
  return shapeOf(shape.cols, shape.rows, shape.cells.filter((_, i) => i !== index));
}

const centreX = (c) => c.x + c.w / 2;

/**
 * The tile an arrow key moves to, or null past the edge (the wall then turns the page).
 * Left and right step through the tiles in order; up and down go to the nearest tile in that direction.
 * @param {LayoutChoice} choice @param {number} slot @param {string} key @returns {number|null}
 */
export function neighbour(choice, slot, key) {
  const shape = resolveShape(choice);
  const at = shape?.cells[slot];
  if (!at) return null;
  if (key === 'ArrowRight') return slot + 1 < shape.cells.length ? slot + 1 : null;
  if (key === 'ArrowLeft') return slot > 0 ? slot - 1 : null;
  const down = key === 'ArrowDown';
  const gapTo = (c) => (down ? c.y - (at.y + at.h) : at.y - (c.y + c.h));
  const best = shape.cells
    .map((c, i) => ({ i, gap: gapTo(c), side: Math.abs(centreX(c) - centreX(at)) }))
    .filter((o) => o.i !== slot && o.gap >= 0)
    .sort((a, b) => a.gap - b.gap || a.side - b.side || a.i - b.i)[0];
  return best ? best.i : null;
}

/** The one tile bigger than all others (shown first on phones), or -1. @param {LayoutChoice} choice */
export function mainSlot(choice) {
  const cells = resolveShape(choice)?.cells ?? [];
  const areas = cells.map((c) => c.w * c.h);
  const max = Math.max(...areas);
  return areas.filter((a) => a === max).length === 1 && areas.length > 1 ? areas.indexOf(max) : -1;
}

/**
 * Where an arrow key lands after going past the edge: Right → first tile, Left → last tile,
 * Down → the top tile nearest the same column, Up → the bottom tile nearest the same column.
 * @param {LayoutChoice} choice @param {number} slot @param {string} key @returns {number}
 */
export function edgeSlot(choice, slot, key) {
  const cells = resolveShape(choice)?.cells ?? [];
  if (key === 'ArrowRight') return 0;
  if (key === 'ArrowLeft') return Math.max(0, cells.length - 1);
  const at = cells[slot];
  if (!at) return 0;
  const edge = key === 'ArrowDown' ? (c) => c.y : (c) => -(c.y + c.h);
  const others = cells.map((c, i) => ({ c, i })).filter((o) => o.i !== slot);
  const pool = others.length ? others : [{ c: at, i: slot }];
  return pool.sort((a, b) => edge(a.c) - edge(b.c)
    || Math.abs(centreX(a.c) - centreX(at)) - Math.abs(centreX(b.c) - centreX(at)) || a.i - b.i)[0].i;
}

const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));

/**
 * A drawn layout made as small as it can be: empty rows and columns around the tiles are cut off, and
 * units are merged when every tile allows it (a 12 × 12 drawing of four equal tiles becomes 2 × 2).
 * Gaps between tiles stay. Returns the matching preset id when there is one.
 * @param {Shape} shape @returns {LayoutChoice|null}
 */
export function normalizeShape(shape) {
  if (!shape?.cells?.length) return null;
  const left = Math.min(...shape.cells.map((c) => c.x));
  const top = Math.min(...shape.cells.map((c) => c.y));
  const cols = Math.max(...shape.cells.map((c) => c.x + c.w)) - left;
  const rows = Math.max(...shape.cells.map((c) => c.y + c.h)) - top;
  const moved = shape.cells.map((c) => ({ ...c, x: c.x - left, y: c.y - top }));
  const k = moved.reduce((g, c) => [c.x, c.y, c.w, c.h].reduce(gcd, g), gcd(cols, rows));
  return sanitizeShape({
    cols: cols / k, rows: rows / k, cells: moved.map((c) => ({ x: c.x / k, y: c.y / k, w: c.w / k, h: c.h / k })),
  });
}
