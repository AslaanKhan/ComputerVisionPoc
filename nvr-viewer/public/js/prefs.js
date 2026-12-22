import { ALL_VIEW_ID, isLayout, sanitizeTiles } from './wall.js';
import { isCustom, legacyChoice, sameChoice, sanitizeShape, shapeCount } from './shapes.js';
import { sanitizePaused } from './paused.js';
import { scopedKey } from './storage-scope.js';

const WALL_KEY = 'nvr-wall';
const RAIL_KEY = 'nvr-rail';
const PAUSED_KEY = 'nvr-paused';
const LAYOUTS_KEY = 'nvr-layouts';
/** Drawn layouts remembered for the Layout menu, newest first. */
export const MAX_RECENT_LAYOUTS = 6;
const VIEW_ID = /^[a-z0-9-]{1,40}$/;

const read = (key) => {
  try { return JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { return null; }
};
const write = (key, value) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* private mode: not remembered */ }
};

/**
 * @typedef {import('./shapes.js').LayoutChoice} LayoutChoice
 * @typedef {{ viewId: string|null, dirty: boolean, allShape: LayoutChoice|null, page: number, shape: LayoutChoice,
 *   layout: number, tiles: ({ nvrId: string, cameraNo: number }|null)[], quality: 'main'|'sub' }} WallPrefs
 */

/** A layout read back from storage; older versions stored a grid size and a "one big camera" flag. */
const storedShape = (shape, layout, focus) => sanitizeShape(shape) ?? (isLayout(layout) ? legacyChoice(layout, focus === true) : null);

/** The wall as it was left: view, layout, arrangement and quality. Starts on "All cameras". @returns {WallPrefs} */
export function loadWallPrefs() {
  const raw = read(scopedKey(WALL_KEY)) ?? {};
  const shape = storedShape(raw.shape, raw.layout, raw.focus) ?? '4';
  const layout = shapeCount(shape);
  const known = typeof raw.viewId === 'string' && VIEW_ID.test(raw.viewId);
  return {
    viewId: raw.viewId === null ? null : (known ? raw.viewId : ALL_VIEW_ID),
    dirty: raw.dirty === true,
    allShape: storedShape(raw.allShape, raw.allLayout, raw.focus),
    page: Number.isInteger(raw.page) && raw.page >= 0 ? raw.page : 0,
    shape,
    layout,
    tiles: sanitizeTiles(raw.tiles, layout),
    quality: raw.quality === 'main' ? 'main' : 'sub',
  };
}

/** @param {WallPrefs} prefs */
export function saveWallPrefs(prefs) {
  write(scopedKey(WALL_KEY), prefs);
}

/** Phone-sized screen (matches the CSS breakpoint where the camera list becomes a slide-over panel). */
const isNarrowScreen = () => typeof matchMedia === 'function' && matchMedia('(max-width: 720px)').matches;

/** Whether the camera list is open, and which recorders are folded. @returns {{ open: boolean, collapsed: string[] }} */
export function loadRailPrefs() {
  const raw = read(scopedKey(RAIL_KEY)) ?? {};
  return {
    // No saved choice yet: open on wider screens, closed on phones so the cameras come first.
    open: typeof raw.open === 'boolean' ? raw.open : !isNarrowScreen(),
    collapsed: Array.isArray(raw.collapsed) ? raw.collapsed.filter((id) => typeof id === 'string') : [],
  };
}

/** @param {{ open: boolean, collapsed: string[] }} prefs */
export function saveRailPrefs(prefs) {
  write(scopedKey(RAIL_KEY), prefs);
}

/** Cameras paused in this browser (each computer keeps its own). @returns {readonly string[]} */
export function loadPaused() {
  return sanitizePaused(read(scopedKey(PAUSED_KEY)));
}

/** @param {readonly string[]} paused */
export function savePaused(paused) {
  write(scopedKey(PAUSED_KEY), paused);
}

/** Layouts drawn in this browser, newest first. @returns {import('./shapes.js').Shape[]} */
export function loadRecentLayouts() {
  const raw = read(LAYOUTS_KEY);
  return (Array.isArray(raw) ? raw : []).map(sanitizeShape).filter(isCustom).slice(0, MAX_RECENT_LAYOUTS);
}

/** Puts a drawn layout first in the remembered list. @param {import('./shapes.js').LayoutChoice} choice */
export function rememberLayout(choice) {
  if (!isCustom(choice)) return loadRecentLayouts();
  const next = [choice, ...loadRecentLayouts().filter((s) => !sameChoice(s, choice))].slice(0, MAX_RECENT_LAYOUTS);
  write(LAYOUTS_KEY, next);
  return next;
}
