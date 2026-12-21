import { el } from './dom.js';
import { icon } from './icons.js';
import { layoutFigure } from './layout-menu.js';
import {
  MAX_SHAPE_TILES, PRESET_IDS, choiceLabel, normalizeShape, toEditable, withCell, withNewCell, withoutCell,
} from './shapes.js';

/**
 * The layout editor: drawn over the wall, on a grid of 16:9 units. Tiles move by dragging, grow or shrink
 * from their corner handle, and never overlap. Keyboard: arrows move the selected tile, Shift + arrows
 * resize it, Delete removes it, Escape closes without changes.
 * @typedef {import('./shapes.js').Shape} Shape
 * @typedef {import('./shapes.js').LayoutChoice} LayoutChoice
 */

const ARROWS = Object.freeze({ ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] });
const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);
const pct = (part, whole) => `${(part / whole) * 100}%`;

/** The cell after a drag of (dx, dy) units, moving the tile or pulling its corner. */
function dragged(start, mode, dx, dy, shape) {
  if (mode === 'move') {
    return { ...start, x: clamp(start.x + dx, 0, shape.cols - start.w), y: clamp(start.y + dy, 0, shape.rows - start.h) };
  }
  return { ...start, w: clamp(start.w + dx, 1, shape.cols - start.x), h: clamp(start.h + dy, 1, shape.rows - start.y) };
}

/**
 * Opens the editor over `host`. Only one is open at a time.
 * @param {{ host: HTMLElement, start: LayoutChoice, names: string[], returnFocus: HTMLElement|null,
 *   onApply: (choice: LayoutChoice) => void }} opts
 *   names: the cameras the tiles hold now, in order, so each tile says which camera goes there.
 * @returns {() => void} closes the editor without applying
 */
export function openLayoutEditor({ host, start, names, returnFocus, onApply }) {
  host.querySelector('.layout-editor')?.remove();
  let shape = toEditable(start);
  let selected = 0;
  let tiles = [];
  let endDrag = () => {};
  /** The menus and camera list stay still while the editor is open, so the layout it edits does not change. */
  const blocked = [...document.querySelectorAll('.topbar, .rail, .app-nav')].filter((n) => !n.inert);
  blocked.forEach((n) => { n.inert = true; });

  const canvas = el('div', { className: 'le-canvas', attrs: { role: 'group', 'aria-label': 'Layout' } });
  const count = el('span', { className: 'le-count', attrs: { 'aria-live': 'polite' } });
  const addBtn = el('button', { className: 'btn btn-sm', attrs: { type: 'button' }, on: { click: addTile } }, [icon('plus'), 'Add tile']);
  const presets = el('div', { className: 'le-presets', attrs: { role: 'group', 'aria-label': 'Start from' } }, PRESET_IDS.map((id) => el('button', {
    className: 'le-preset', attrs: { type: 'button', title: `Start from ${choiceLabel(id)}`, 'aria-label': `Start from ${choiceLabel(id)}` },
    on: { click: () => replace(toEditable(id), 0) },
  }, [layoutFigure(id, { height: 16 })])));
  const root = el('section', { className: 'layout-editor', attrs: { role: 'dialog', 'aria-label': 'Customise layout' } }, [
    el('header', { className: 'le-bar' }, [
      el('div', { className: 'le-title' }, [el('strong', { text: 'Customise layout' }), count]),
      el('span', { className: 'le-label', text: 'Start from' }),
      presets,
      addBtn,
      el('span', { className: 'le-spacer' }),
      el('button', { className: 'btn btn-quiet btn-sm', text: 'Cancel', attrs: { type: 'button' }, on: { click: () => close() } }),
      el('button', { className: 'btn btn-primary btn-sm', text: 'Use this layout', attrs: { type: 'button' }, on: { click: apply } }),
    ]),
    el('p', {
      className: 'le-help',
      text: 'Drag a tile to move it and pull its corner to resize it. Tiles snap to the grid and cannot overlap. '
        + 'Keyboard: arrows move the selected tile, Shift + arrows resize it, Delete removes it.',
    }),
    el('div', { className: 'le-stage' }, [canvas]),
  ]);

  function close(applied = false) {
    endDrag();
    blocked.forEach((n) => { n.inert = false; });
    root.remove();
    if (!applied) returnFocus?.focus({ preventScroll: true });
  }

  function apply() {
    const choice = normalizeShape(shape);
    close(true);
    if (choice) onApply(choice);
    returnFocus?.focus({ preventScroll: true });
  }

  /** Replaces the whole layout (a preset picked, a tile added or removed) and redraws every tile. */
  function replace(next, select) {
    shape = next;
    selected = clamp(select, 0, shape.cells.length - 1);
    buildTiles();
    tiles[selected]?.focus({ preventScroll: true });
  }

  function addTile() {
    const added = withNewCell(shape);
    if (added) replace(added.shape, added.index);
  }

  function removeTile(index) {
    const next = withoutCell(shape, index);
    if (next) replace(next, Math.min(index, next.cells.length - 1));
  }

  /** Moves or resizes one tile when the result fits; otherwise nothing changes. */
  function setCell(index, cell) {
    const next = withCell(shape, index, cell);
    if (!next) return false;
    shape = next;
    place();
    return true;
  }

  function onPointerDown(e, index, mode) {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    select(index);
    const tile = tiles[index];
    tile.focus({ preventScroll: true });
    tile.setPointerCapture(e.pointerId);
    const rect = canvas.getBoundingClientRect();
    const unitW = rect.width / shape.cols;
    const unitH = rect.height / shape.rows;
    const begin = shape.cells[index];
    const from = { x: e.clientX, y: e.clientY };
    tile.classList.add('dragging');
    const onMove = (ev) => {
      const dx = Math.round((ev.clientX - from.x) / unitW);
      const dy = Math.round((ev.clientY - from.y) / unitH);
      setCell(index, dragged(begin, mode, dx, dy, shape));
    };
    const onUp = () => {
      tile.classList.remove('dragging');
      tile.removeEventListener('pointermove', onMove);
      tile.removeEventListener('pointerup', onUp);
      tile.removeEventListener('pointercancel', onUp);
      endDrag = () => {};
    };
    endDrag();
    endDrag = onUp;
    tile.addEventListener('pointermove', onMove);
    tile.addEventListener('pointerup', onUp);
    tile.addEventListener('pointercancel', onUp);
  }

  function onTileKey(e, index) {
    const step = ARROWS[e.key];
    if (step) {
      e.preventDefault();
      const c = shape.cells[index];
      setCell(index, e.shiftKey
        ? { ...c, w: c.w + step[0], h: c.h + step[1] }
        : { ...c, x: c.x + step[0], y: c.y + step[1] });
    } else if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      removeTile(index);
    }
  }

  function select(index) {
    selected = index;
    tiles.forEach((t, i) => t.classList.toggle('selected', i === index));
  }

  function buildTiles() {
    endDrag(); // a drag in progress belonged to the old tiles
    tiles = shape.cells.map((_, i) => {
      const name = names[i] ?? '';
      const remove = el('button', {
        className: 'le-remove', attrs: { type: 'button', title: 'Remove this tile', 'aria-label': `Remove tile ${i + 1}` },
        on: { click: (e) => { e.stopPropagation(); removeTile(i); }, pointerdown: (e) => e.stopPropagation() },
      }, [icon('x', { size: 12 })]);
      const handle = el('span', { className: 'le-handle', attrs: { title: 'Drag to resize', 'aria-hidden': 'true' } });
      handle.addEventListener('pointerdown', (e) => onPointerDown(e, i, 'resize'));
      const tile = el('div', {
        className: 'le-tile',
        attrs: { tabindex: '0', role: 'button', 'aria-label': `Tile ${i + 1}${name ? `, ${name}` : ''}. Arrows move it, Shift + arrows resize it.` },
        on: { pointerdown: (e) => onPointerDown(e, i, 'move'), keydown: (e) => onTileKey(e, i), focus: () => select(i) },
      }, [
        el('span', { className: 'le-num', text: String(i + 1) }),
        name ? el('span', { className: 'le-name', text: name }) : null,
        remove, handle,
      ]);
      return tile;
    });
    canvas.replaceChildren(...tiles);
    place();
    select(selected);
  }

  /** Puts every tile where the layout says, and updates the counts. */
  function place() {
    canvas.style.setProperty('--cols', String(shape.cols));
    canvas.style.setProperty('--rows', String(shape.rows));
    shape.cells.forEach((c, i) => {
      const s = tiles[i].style;
      s.left = pct(c.x, shape.cols);
      s.top = pct(c.y, shape.rows);
      s.width = pct(c.w, shape.cols);
      s.height = pct(c.h, shape.rows);
    });
    const n = shape.cells.length;
    tiles.forEach((t) => t.querySelector('.le-remove').toggleAttribute('hidden', n === 1));
    count.textContent = `${n} camera${n === 1 ? '' : 's'} a page`;
    const full = n >= MAX_SHAPE_TILES || !withNewCell(shape);
    addBtn.disabled = full;
    addBtn.title = full ? 'No free space: make a tile smaller first' : 'Add a tile in the first free space';
  }

  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    close();
  });

  host.append(root);
  buildTiles();
  tiles[0]?.focus({ preventScroll: true });
  return () => close();
}
