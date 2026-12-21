import { el } from './dom.js';
import { icon } from './icons.js';
import { edgeSlot, legacyChoice, neighbour, resolveShape } from './shapes.js';

/**
 * Keyboard shortcuts for the wall. `keyAction` is pure (no DOM), so it can be tested in Node;
 * `installShortcuts` reads the page and calls the app's existing actions.
 *
 * @typedef {{ key: string, ctrlKey?: boolean, metaKey?: boolean, altKey?: boolean, repeat?: boolean,
 *   isComposing?: boolean, defaultPrevented?: boolean, inEditable?: boolean, onControl?: boolean }} KeyInput
 *   inEditable: focus is in a text box, list box or editable text. onControl: focus is on a button-like control.
 * @typedef {{ dialogOpen?: boolean, menuOpen?: boolean, statusOpen?: boolean, pages?: number, page?: number,
 *   layout?: number, shape?: import('./shapes.js').LayoutChoice, focus?: boolean, enlarged?: boolean,
 *   selectedSlot?: number }} KeyContext
 *   shape: the wall's layout; without it, `layout` (and `focus` for "1 big + 3") give a square grid.
 * @typedef {{ type: 'layout', layout: number } | { type: 'wall-mode' } | { type: 'page', delta: number, slot: number }
 *   | { type: 'select', slot: number } | { type: 'enlarge' } | { type: 'pause' } | { type: 'help' }} KeyAction
 */

/** Grid size for each number key ("0" stands for 16, the biggest grid). */
const LAYOUT_KEYS = Object.freeze({ 1: 1, 4: 4, 9: 9, 0: 16 });
const ARROW_KEYS = Object.freeze(['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
const EDITABLE = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])';
const CONTROL = 'button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="menuitemradio"], '
  + '[role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="option"]';

/** The list shown by "?" (keys as printed on the keyboard, then what they do). */
export const SHORTCUT_HELP = Object.freeze([
  { keys: ['1', '4', '9', '0'], text: 'Show 1, 4, 9 or 16 cameras (0 means 16)' },
  { keys: ['F'], text: 'Full screen: show only the video, or show the menus again' },
  { keys: ['←', '→', '↑', '↓'], text: 'Move between cameras. Going past the edge shows the next or previous page' },
  { keys: ['Enter'], text: 'Enlarge the selected camera, or go back to the grid' },
  { keys: ['P'], text: 'Pause the selected camera, or play it again' },
  { keys: ['Esc'], text: 'Close details, or leave full screen' },
  { keys: ['?'], text: 'Show this list' },
]);

/** A shortcut is never taken over a dialog, a menu, the Status & help drawer, a text box or a held modifier. */
function isBlocked(input, context) {
  return Boolean(
    input.ctrlKey || input.metaKey || input.altKey || input.isComposing || input.defaultPrevented || input.inEditable
    || context.dialogOpen || context.menuOpen || context.statusOpen,
  );
}

/** Square grids of any size, for a context that gives only a tile count. */
function squareShape(layout) {
  const cols = Math.max(1, Math.round(Math.sqrt(layout)));
  return {
    cols, rows: Math.ceil(layout / cols),
    cells: Array.from({ length: layout }, (_, i) => ({ x: i % cols, y: Math.floor(i / cols), w: 1, h: 1 })),
  };
}

/** The layout the arrows move around. */
function contextShape(context, layout) {
  const shape = resolveShape(context.shape ?? legacyChoice(layout, Boolean(context.focus)));
  return shape && shape.cells.length === layout ? shape : squareShape(layout);
}

/**
 * Where an arrow key takes the selection: to the next tile in that direction. Past the edge of the
 * layout it continues on the next or previous page (wrapping round), or wraps within a single page.
 * @param {string} key @param {{ slot: number, page: number, pages: number, shape: object }} at
 * @returns {{ page: number, slot: number }}
 */
function arrowTarget(key, { slot, page, pages, shape }) {
  const near = neighbour(shape, slot, key);
  if (near !== null) return { page, slot: near };
  const forward = key === 'ArrowRight' || key === 'ArrowDown';
  return { page: (page + (forward ? 1 : pages - 1)) % pages, slot: edgeSlot(shape, slot, key) };
}

/** Arrows move the selection around the grid, turning the page at its edges. */
function arrowAction(key, context) {
  const layout = Math.max(1, context.layout ?? 1);
  const pages = Math.max(1, context.pages ?? 1);
  if (context.enlarged || (layout === 1 && pages === 1)) return null;
  const page = Math.min(Math.max(0, context.page ?? 0), pages - 1);
  const slot = Math.min(Math.max(0, context.selectedSlot ?? 0), layout - 1);
  const to = arrowTarget(key, { slot, page, pages, shape: contextShape(context, layout) });
  return to.page === page ? { type: 'select', slot: to.slot } : { type: 'page', delta: to.page - page, slot: to.slot };
}

/**
 * What a key press should do, or null when it is not a shortcut here.
 * Escape is left alone on purpose: the drawer and full screen already handle it.
 * @param {KeyInput} input @param {KeyContext} [context] @returns {KeyAction|null}
 */
export function keyAction(input, context = {}) {
  if (!input || typeof input.key !== 'string' || isBlocked(input, context)) return null;
  const { key } = input;
  if (ARROW_KEYS.includes(key)) return arrowAction(key, context);
  if (input.repeat) return null; // holding a key must not flicker the wall
  if (key in LAYOUT_KEYS) return { type: 'layout', layout: LAYOUT_KEYS[key] };
  if (key === 'f' || key === 'F') return { type: 'wall-mode' };
  if (key === 'Enter') return input.onControl ? null : { type: 'enlarge' };
  if (key === 'p' || key === 'P') return context.enlarged ? null : { type: 'pause' };
  if (key === '?') return { type: 'help' };
  return null;
}

/**
 * Where the key was pressed, as plain flags for keyAction.
 * @param {{ closest?: (sel: string) => unknown, isContentEditable?: boolean }|null} target
 * @returns {{ inEditable: boolean, onControl: boolean }}
 */
export function describeTarget(target) {
  if (!target || typeof target.closest !== 'function') return { inEditable: false, onControl: false };
  return {
    inEditable: Boolean(target.isContentEditable || target.closest(EDITABLE)),
    onControl: Boolean(target.closest(CONTROL)),
  };
}

function helpRow({ keys, text }) {
  return [
    el('dt', {}, keys.map((k) => el('kbd', { text: k }))),
    el('dd', { text }),
  ];
}

/** Opens the small "Keyboard shortcuts" dialog (Esc, Close or the X button closes it). */
export function showShortcutsHelp() {
  const dialog = el('dialog', { className: 'confirm-dialog shortcuts-dialog', attrs: { 'aria-labelledby': 'shortcuts-title' } });
  const close = () => dialog.close();
  dialog.append(el('div', { className: 'dialog-body' }, [
    el('div', { className: 'dialog-head' }, [
      el('h2', { text: 'Keyboard shortcuts', attrs: { id: 'shortcuts-title' } }),
      el('button', { className: 'icon-btn', attrs: { type: 'button', title: 'Close', 'aria-label': 'Close' }, on: { click: close } }, [icon('x')]),
    ]),
    el('dl', { className: 'shortcut-list' }, SHORTCUT_HELP.flatMap(helpRow)),
    el('p', { className: 'shortcut-note', text: 'Shortcuts work when you are not typing in a box.' }),
    el('div', { className: 'dialog-actions' }, [
      el('button', { className: 'btn btn-primary', text: 'Close', attrs: { type: 'button', autofocus: '' }, on: { click: close } }),
    ]),
  ]));
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
}

/** What the page shows right now that decides whether shortcuts may run. */
function pageContext() {
  return {
    dialogOpen: Boolean(document.querySelector('dialog[open], .layout-editor')),
    menuOpen: Boolean(document.querySelector('.menu')),
    statusOpen: Boolean(document.querySelector('.diagnostics.on')),
  };
}

function runAction(action, handlers) {
  if (action.type === 'layout') handlers.onLayout(action.layout);
  else if (action.type === 'wall-mode') handlers.onWallMode();
  else if (action.type === 'page') { handlers.onPage(action.delta); handlers.onSelectSlot(action.slot); }
  else if (action.type === 'select') handlers.onSelectSlot(action.slot);
  else if (action.type === 'enlarge') handlers.onEnlarge();
  else if (action.type === 'pause') handlers.onTogglePause?.();
  else if (action.type === 'help') (handlers.onHelp ?? showShortcutsHelp)();
}

/**
 * Listens for shortcut keys on the whole page and calls the matching app action.
 * @param {{ getContext: () => { pages: number, page: number, layout: number, enlarged: boolean, selectedSlot: number },
 *   onLayout: (layout: number) => void, onWallMode: () => void, onPage: (delta: number) => void,
 *   onSelectSlot: (slot: number) => void, onEnlarge: () => void, onTogglePause?: () => void, onHelp?: () => void,
 *   isActive?: () => boolean }} handlers  isActive: false while another section than Live is shown
 * @returns {() => void} removes the listener
 */
export function installShortcuts(handlers) {
  const onKeyDown = (e) => {
    if (handlers.isActive && !handlers.isActive()) return; // the wall is not on screen
    const input = {
      key: e.key, ctrlKey: e.ctrlKey, metaKey: e.metaKey, altKey: e.altKey, repeat: e.repeat,
      isComposing: e.isComposing, defaultPrevented: e.defaultPrevented, ...describeTarget(e.target),
    };
    const action = keyAction(input, { ...handlers.getContext(), ...pageContext() });
    if (!action) return;
    e.preventDefault();
    runAction(action, handlers);
  };
  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
}
