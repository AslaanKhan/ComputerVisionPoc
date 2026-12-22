// Pop-out windows, seen from the main window: opens them, knows which are open (they say so on a
// BroadcastChannel every few seconds, and when they close), brings a camera back, and remembers a
// set of windows with where each sat, to open them again later (for a second or third screen).
// A camera shown in its own window is not played on the main wall meanwhile, so it is never sent twice.
import {
  MAX_POPOUTS, POPOUT_CHANNEL, cleanLayout, cleanRect, cleanTarget, popoutId, popoutUrl, showsCamera, windowFeatures,
} from './popout-model.js';
import { scopedKey } from '../storage-scope.js';

const LAYOUT_KEY = 'nvr-popout-layout';
/** A window not heard from for this long is taken as closed (it says it is there every 4 s). */
const GONE_AFTER_MS = 12_000;
const CHECK_MS = 1000;
/** A window that said it is closing but says "here" again within this time only reloaded. */
const RELOAD_GRACE_MS = 2500;

const readLayout = () => { try { return cleanLayout(JSON.parse(localStorage.getItem(scopedKey(LAYOUT_KEY)) ?? '[]')); } catch { return []; } };
const writeLayout = (list) => { try { localStorage.setItem(scopedKey(LAYOUT_KEY), JSON.stringify(list)); } catch { /* private mode: not remembered */ } };

/**
 * Where to put a new window when nothing is remembered: on another screen, if the browser lets this
 * page place windows there (asked once with "Use my other screens"). Null: the browser decides.
 * @returns {Promise<import('./popout-model.js').Rect|null>}
 */
async function otherScreenRect() {
  try {
    if (!('getScreenDetails' in window)) return null;
    const permission = await navigator.permissions.query({ name: 'window-management' });
    if (permission.state !== 'granted') return null;
    const details = await window.getScreenDetails();
    const other = details.screens.find((s) => s !== details.currentScreen);
    return other ? cleanRect({ x: other.availLeft, y: other.availTop, w: other.availWidth, h: other.availHeight }) : null;
  } catch {
    return null;
  }
}

/**
 * @param {{ onChange: () => void, showMessage: (kind: string, text: string) => void }} deps
 */
export function createPopouts({ onChange, showMessage }) {
  /** id -> { target, title, rect, win, heardAt } */
  const open = new Map();
  const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(POPOUT_CHANNEL) : null;
  let remembered = readLayout();

  const changed = () => onChange();

  channel?.addEventListener('message', ({ data }) => {
    const id = String(data?.id ?? '');
    // A window that reloads says "gone" and then "here" again: it is only taken as closed when it
    // stays quiet for a moment (or, for a window opened here, when the browser says it closed).
    if (data?.type === 'gone') { const e = open.get(id); if (e) open.set(id, { ...e, goneAt: Date.now() }); return; }
    if (data?.type !== 'here') return;
    const target = cleanTarget(data.target);
    if (!target || popoutId(target) !== id) return;
    const known = open.get(id);
    open.set(id, { target, title: String(data.title ?? '').slice(0, 60), rect: cleanRect(data.rect), win: known?.win ?? null, heardAt: Date.now() });
    if (!known) changed();
  });

  setInterval(() => {
    let any = false;
    open.forEach((entry, id) => {
      const quiet = entry.goneAt ? Date.now() - entry.goneAt > RELOAD_GRACE_MS : Date.now() - entry.heardAt > GONE_AFTER_MS;
      const closed = entry.win ? entry.win.closed : quiet;
      if (closed) { open.delete(id); any = true; }
    });
    if (any) changed();
  }, CHECK_MS);
  // A reloaded main window learns which windows are still open.
  channel?.postMessage({ type: 'ping' });

  /** Opens (or brings forward) a window; false when the browser blocked it. */
  async function show(target, title, rect = null) {
    const id = popoutId(target);
    const place = rect ?? (await otherScreenRect());
    const win = window.open(popoutUrl(target, title), id, windowFeatures(place));
    if (!win) return false;
    open.set(id, { target, title, rect: place, win, heardAt: Date.now() });
    changed();
    return true;
  }

  const blocked = () => showMessage('error', 'The browser blocked the new window. Allow pop-ups for this site (in the address bar), then try again.');

  /** @param {import('./popout-model.js').PopoutTarget} target @param {string} title */
  async function openWindow(target, title) {
    if (open.size >= MAX_POPOUTS && !open.has(popoutId(target))) {
      showMessage('error', `Up to ${MAX_POPOUTS} pop-out windows can be open. Close one first.`);
      return;
    }
    if (!(await show(target, title))) blocked();
  }

  function remember() {
    remembered = cleanLayout([...open.entries()].map(([id, e]) => ({ id, target: e.target, title: e.title, rect: e.rect })));
    writeLayout(remembered);
    showMessage('info', `Remembered ${remembered.length} window${remembered.length === 1 ? '' : 's'}. Open them again from the View menu.`);
    changed();
  }

  /** Opens the remembered windows that are not open. A browser that allows one window per click stops after the first. */
  async function reopen() {
    const todo = remembered.filter((e) => !open.has(e.id));
    for (const [i, entry] of todo.entries()) {
      if (await show(entry.target, entry.title, entry.rect)) continue;
      if (i === 0) blocked();
      else showMessage('info', `The browser opened ${i} of ${todo.length} windows. Choose “Open my remembered windows” again for the next, or allow pop-ups for this site to open them all at once.`);
      return;
    }
  }

  return Object.freeze({
    open: openWindow,
    /** Whether this camera plays in its own window (the main wall then shows a placeholder). */
    isPoppedOut: (ref) => [...open.values()].some((e) => showsCamera(e.target, ref)),
    /** Closes a camera's window; its tile on the wall plays again. */
    bringBack(ref) {
      open.forEach((entry, id) => {
        if (!showsCamera(entry.target, ref)) return;
        entry.win?.close();
        channel?.postMessage({ type: 'close', id });
        open.delete(id);
      });
      changed();
    },
    /** Items for the View menu. @param {{ target: object, title: string }|null} current  what "Pop out this view" opens */
    menuItems(current) {
      const notOpen = remembered.filter((e) => !open.has(e.id));
      const canAskScreens = 'getScreenDetails' in window;
      return [
        { heading: 'Pop-out windows' },
        current ? { label: 'Pop out this view', icon: 'app-window', reason: 'Into its own window, for another screen', onSelect: () => openWindow(current.target, current.title) } : null,
        open.size ? { label: `Remember these ${open.size} window${open.size === 1 ? '' : 's'}`, icon: 'floppy-disk', reason: 'And where each one sits', onSelect: remember } : null,
        notOpen.length ? { label: `Open my remembered windows (${notOpen.length})`, icon: 'app-window', onSelect: reopen } : null,
        canAskScreens ? { label: 'Use my other screens…', icon: 'monitor-play', reason: 'Lets new windows open on another screen', onSelect: () => window.getScreenDetails().catch(() => undefined) } : null,
      ].filter(Boolean);
    },
  });
}
