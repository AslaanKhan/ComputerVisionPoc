// Which windows were open and where each sat, so the app opens the same way on the same screens.

const MAX_WINDOWS = 12;
const MIN_SIDE = 200;
/** This much of a window must be on a screen, or it could not be found or moved. */
const MIN_VISIBLE = 80;
export const DEFAULT_SIZE = Object.freeze({ width: 1360, height: 860 });

/** @typedef {{ x: number, y: number, width: number, height: number }} Bounds */
/** @typedef {{ path: string, main: boolean, bounds: Bounds, isMaximized: boolean, isFullScreen: boolean }} Place */

const overlap = (aStart, aSize, bStart, bSize) => Math.min(aStart + aSize, bStart + bSize) - Math.max(aStart, bStart);

/** Whether enough of a window is on one of the screens. @param {Bounds} b @param {Bounds[]} screens */
export const isOnScreen = (b, screens) => screens.some((s) => overlap(b.x, b.width, s.x, s.width) >= MIN_VISIBLE && overlap(b.y, b.height, s.y, s.height) >= MIN_VISIBLE);

/** One of the app's own pages, as kept: "/…" with its query and place in the app; '' for anything else. */
export function pagePath(url, origin) {
  try {
    const u = new URL(url, origin);
    const isPage = u.origin === origin && ['/', '/index.html', '/popout.html'].includes(u.pathname);
    // A link with a one-time code (an invitation) is used once: it is not opened again.
    if (!isPage || /token=/.test(u.hash + u.search)) return isPage ? '/' : '';
    return `${u.pathname}${u.search}${u.hash}`;
  } catch {
    return '';
  }
}

/** The windows as kept last time, made safe: known pages only, and a window that is off every screen gets the usual place. */
export function cleanPlaces(raw, screens, origin) {
  const list = (Array.isArray(raw) ? raw : []).flatMap((p) => {
    const page = pagePath(String(p?.path ?? ''), origin);
    if (!page) return [];
    const b = p?.bounds ?? {};
    const ok = [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width >= MIN_SIDE && b.height >= MIN_SIDE && isOnScreen(b, screens);
    return [{ path: page, main: p.main === true, bounds: ok ? { x: b.x, y: b.y, width: b.width, height: b.height } : null, isMaximized: p.isMaximized === true, isFullScreen: p.isFullScreen === true }];
  }).slice(0, MAX_WINDOWS);
  const mainAt = list.findIndex((p) => p.main);
  const rest = list.filter((_, i) => i !== mainAt).map((p) => ({ ...p, main: false }));
  const main = mainAt >= 0 ? list[mainAt] : { path: '/', main: true, bounds: null, isMaximized: false, isFullScreen: false };
  return [main, ...rest];
}
