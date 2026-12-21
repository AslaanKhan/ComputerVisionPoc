import {
  ALL_VIEW_ID, MAX_WALL_TILES, autoLayout, clampPage, fitTiles, pageCount, pageOf, placeAt, sanitizeTiles,
  swapAt, trimTiles,
} from './wall.js';
import { legacyChoice, sameChoice, sanitizeShape, shapeCount } from './shapes.js';

/**
 * Wall state transitions. Every function is pure: it takes the wall and returns a new one.
 * `refs` is every known camera in "All cameras" order (see allCameraRefs).
 * @typedef {import('./shapes.js').LayoutChoice} LayoutChoice
 * @typedef {{ nvrId: string, cameraNo: number }} TileRef
 * @typedef {{ viewId: string|null, dirty: boolean, allShape: LayoutChoice|null, page: number, shape: LayoutChoice,
 *   layout: number, tiles: (TileRef|null)[], quality: 'main'|'sub', selectedSlot: number,
 *   enlarged: { ref: TileRef, slot: number }|null }} Wall
 *   shape: where each tile of a page sits (a preset id or a drawn layout); layout: tiles per page.
 *   allShape: the layout picked for "All cameras", or null for the automatic grid size.
 *   viewId: 'all' (built-in), a saved view's id, or null for an arrangement that is not saved.
 *   tiles: in "All cameras" unused; otherwise the arrangement in order, shown a page at a time.
 *   Walls saved by older versions carry `layout`/`allLayout`/`focus` instead of shapes; they still work.
 * @typedef {{ layout: number, shape: LayoutChoice, tiles: (TileRef|null)[], page: number, pages: number,
 *   list: (TileRef|null)[], quality: 'main'|'sub', single: boolean, focus: boolean }} ShownWall
 *   tiles: this page's tiles. list: every camera of the view in order, across all pages.
 *   focus: the layout is "1 big + 3" (kept for older callers).
 */

/** The layout of a saved arrangement, reading older settings too. @param {object} wall @returns {LayoutChoice} */
const arrangedShape = (wall) => ('shape' in wall ? sanitizeShape(wall.shape) : legacyChoice(wall.layout, wall.focus === true)) ?? '4';

/** The layout of "All cameras", or null for automatic. @param {object} wall @returns {LayoutChoice|null} */
const allChoice = (wall) => ('allShape' in wall ? sanitizeShape(wall.allShape) : legacyChoice(wall.allLayout, wall.focus === true));

/**
 * What the wall shows right now.
 * @param {Wall} wall @param {TileRef[]} refs @returns {ShownWall}
 */
export function shownWall(wall, refs) {
  if (wall.enlarged) {
    const list = [wall.enlarged.ref];
    return { layout: 1, shape: '1', tiles: list, page: 0, pages: 1, list, quality: 'main', single: true, focus: false };
  }
  const isAll = wall.viewId === ALL_VIEW_ID;
  const list = isAll ? refs : (wall.tiles ?? []);
  const shape = isAll ? (allChoice(wall) ?? String(autoLayout(refs.length))) : arrangedShape(wall);
  const layout = shapeCount(shape);
  const pages = pageCount(list.length, layout);
  const page = clampPage(wall.page, pages);
  return {
    layout, shape, tiles: pageOf(list, layout, page), page, pages, list, quality: wall.quality, single: layout === 1,
    focus: sameChoice(shape, '1+3'),
  };
}

/**
 * The wall after a hand-made change: "All cameras" becomes an unsaved arrangement of every camera
 * (so it keeps its pages), a saved view is marked changed.
 */
function edited(wall, shown, list, selectedSlot) {
  const fromAll = wall.viewId === ALL_VIEW_ID;
  return {
    ...wall, enlarged: null, shape: shown.shape, layout: shown.layout, page: shown.page, tiles: trimTiles(list), selectedSlot,
    viewId: fromAll ? null : wall.viewId, dirty: fromAll ? false : wall.viewId !== null,
  };
}

/** Where a tile of the page on screen sits in the whole arrangement. */
const indexOf = (shown, slot) => shown.page * shown.layout + slot;

/** Puts a camera on a tile (from a drop or a click in the list). @param {Wall} wall @param {TileRef[]} refs @param {TileRef} ref @param {number} slot @returns {Wall} */
export function withPlaced(wall, refs, ref, slot) {
  const shown = shownWall({ ...wall, enlarged: null }, refs);
  const target = Math.min(Math.max(0, slot), shown.layout - 1);
  return edited(wall, shown, placeAt(shown.list, ref, indexOf(shown, target)), target);
}

/** Swaps two tiles (a tile dragged onto another). @param {Wall} wall @param {TileRef[]} refs @param {number} from @param {number} to @returns {Wall} */
export function withSwap(wall, refs, from, to) {
  if (from === to || wall.enlarged) return wall;
  const shown = shownWall(wall, refs);
  return edited(wall, shown, swapAt(shown.list, indexOf(shown, from), indexOf(shown, to)), to);
}

/**
 * Changes the layout. The cameras are paged: the first camera on screen stays on screen, and none is
 * dropped. A small arrangement that fits on one page gets its new tiles filled with cameras not on it yet.
 * @param {Wall} wall @param {TileRef[]} refs @param {LayoutChoice} choice @returns {Wall}
 */
export function withShape(wall, refs, choice) {
  const shape = sanitizeShape(choice);
  if (!shape) return wall;
  const layout = shapeCount(shape);
  const base = { ...wall, enlarged: null };
  const shown = shownWall(base, refs);
  const page = Math.floor((shown.page * shown.layout) / layout);
  if (base.viewId === ALL_VIEW_ID) return { ...base, allShape: shape, page, selectedSlot: 0 };
  const tiles = shown.list.length <= layout ? fitTiles(shown.list, layout, refs) : shown.list;
  return {
    ...base, shape, layout, page, tiles: trimTiles(tiles), selectedSlot: Math.min(base.selectedSlot, layout - 1),
    dirty: base.viewId !== null,
  };
}

/**
 * Changes the grid size (and, for 4 tiles, whether one camera is big): the older form of withShape.
 * @param {Wall} wall @param {TileRef[]} refs @param {number} layout @param {boolean} [focus]
 */
export function withLayout(wall, refs, layout, focus = false) {
  const choice = legacyChoice(layout, focus);
  return choice ? withShape(wall, refs, choice) : wall;
}

/** Moves to another page of the view. @param {Wall} wall @param {TileRef[]} refs @param {number} delta */
export function withPage(wall, refs, delta) {
  const shown = shownWall(wall, refs);
  return { ...wall, page: clampPage(shown.page + delta, shown.pages), selectedSlot: 0 };
}

/**
 * Switches to a view: the built-in one (back to the automatic grid size) or a saved one.
 * @param {Wall} wall @param {string} id @param {{ id: string, shape: LayoutChoice, tiles: (TileRef|null)[] }[]} saved
 * @returns {Wall}
 */
export function withView(wall, id, saved) {
  const base = { ...wall, enlarged: null, selectedSlot: 0, dirty: false };
  if (id === ALL_VIEW_ID) return { ...base, viewId: ALL_VIEW_ID, allShape: null, page: 0 };
  const view = saved.find((v) => v.id === id);
  if (!view) return wall;
  const shape = arrangedShape(view);
  const layout = shapeCount(shape);
  return { ...base, viewId: view.id, page: 0, shape, layout, tiles: sanitizeTiles(view.tiles, layout) };
}

/** Shows every camera of one recorder as a new unsaved arrangement, on pages. @param {Wall} wall @param {TileRef[]} recorderRefs */
export function withOnly(wall, recorderRefs) {
  const layout = autoLayout(recorderRefs.length);
  return {
    ...wall, enlarged: null, viewId: null, dirty: false, shape: String(layout), layout, page: 0,
    tiles: trimTiles(recorderRefs.slice(0, MAX_WALL_TILES)), selectedSlot: 0,
  };
}

/** Enlarges a tile to the whole wall, or (when enlarged) goes back. @param {Wall} wall @param {TileRef[]} refs @param {number} slot */
export function withExpand(wall, refs, slot) {
  if (wall.enlarged) return { ...wall, enlarged: null, selectedSlot: wall.enlarged.slot };
  const ref = shownWall(wall, refs).tiles[slot];
  if (!ref) return wall;
  return { ...wall, enlarged: { ref, slot }, selectedSlot: 0 };
}

/**
 * Whether the wall holds work that is not saved: a hand-made arrangement with cameras on it, or a
 * saved view with changes. Something that replaces the wall (a phone link) asks first then.
 * @param {Wall} wall @returns {boolean}
 */
export function hasUnsavedArrangement(wall) {
  if (wall.viewId === ALL_VIEW_ID) return false;
  if (wall.viewId === null) return (wall.tiles ?? []).some(Boolean);
  return wall.dirty === true;
}

/**
 * Enlarges any camera, on the wall or not (a phone link to one camera). Back to grid returns to
 * the wall as it was. @param {Wall} wall @param {TileRef|null} ref
 */
export function withFocused(wall, ref) {
  if (!ref) return wall;
  const base = wall.enlarged ? withExpand(wall, [], 0) : wall;
  return { ...base, enlarged: { ref, slot: base.selectedSlot ?? 0 }, selectedSlot: 0 };
}

/** The part of the wall worth remembering across reloads. @param {Wall} wall */
export function wallPrefsOf(wall) {
  const shape = arrangedShape(wall);
  const { viewId, dirty, page, tiles, quality } = wall;
  return { viewId, dirty, allShape: allChoice(wall), page, shape, layout: shapeCount(shape), tiles, quality };
}
