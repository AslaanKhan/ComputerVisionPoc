// Touch and mouse on the picture of a recording: tap, double tap on a side (more taps add up),
// press and hold, swipe through time, pinch and drag a zoomed picture. createGestures is pure (points in, actions
// out), so it can be tested in Node; attachGestures feeds it a real element's pointer events.

/** A finger or the mouse may wobble this much and still be a tap. */
const SLOP_PX = 10;
/** Two taps within this are a double tap; one tap acts after it. */
export const DOUBLE_TAP_MS = 260;
/** A press this long without moving is a hold. */
export const HOLD_MS = 450;
/** After a double tap, each further tap on that side within this adds another skip. */
export const CHAIN_MS = 700;
/** The left and right parts of the picture that skip; the middle is neither. */
const SIDE_SHARE = 0.38;

/**
 * @typedef {{ id: number, x: number, y: number, width: number, touch: boolean }} Point  px inside the picture
 * @typedef {{ onTap: (p: { touch: boolean }) => void, onSkip: (side: 1|-1) => void, onDouble: () => void,
 *   onScrubStart: () => void, onScrub: (share: number) => void, onScrubEnd: (cancelled: boolean) => void,
 *   onPinch: (factor: number, at: { x: number, y: number }) => void, onPan: (dx: number, dy: number) => void,
 *   onHold: (on: boolean) => void, canHold: () => boolean, canScrub: () => boolean, canPan: () => boolean, canPinch: () => boolean }} Handlers
 *   onScrub: how far the finger has moved, as a share of the picture's width (-1 to 1)
 */

const sideOf = ({ x, width }) => (x < width * SIDE_SHARE ? -1 : x > width * (1 - SIDE_SHARE) ? 1 : 0);

/**
 * @param {Handlers} on
 * @param {{ now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [time]
 */
export function createGestures(on, { now = Date.now, setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t) } = {}) {
  /** id -> { start: Point, last: Point } */
  const points = new Map();
  let mode = 'idle'; // idle | press | hold | scrub | pan | pinch | ignore
  let holdTimer = null;
  let tap = null; // the first tap of a possible double tap: { side, timer }
  let chain = { side: 0, until: 0 };

  const forgetTap = () => { if (tap) clearTimer(tap.timer); tap = null; };

  /** The press becomes a hold unless something else happens first. */
  function awaitHold() {
    clearTimer(holdTimer);
    holdTimer = setTimer(() => {
      if (mode !== 'press' || !on.canHold()) return;
      forgetTap();
      mode = 'hold';
      on.onHold(true);
    }, HOLD_MS);
  }
  function endHold() {
    clearTimer(holdTimer);
    if (mode === 'hold') on.onHold(false);
  }

  function pinchOf() {
    const [a, b] = [...points.values()].map((p) => p.last);
    return { gap: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), at: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }

  function tapped(point) {
    const side = sideOf(point);
    if (side && side === chain.side && now() < chain.until) {
      chain = { side, until: now() + CHAIN_MS };
      on.onSkip(side);
      return;
    }
    if (tap && tap.side === side) {
      forgetTap();
      if (!side) { on.onDouble(); return; }
      chain = { side, until: now() + CHAIN_MS };
      on.onSkip(side);
      return;
    }
    if (tap) { forgetTap(); }
    tap = { side, timer: setTimer(() => { tap = null; on.onTap({ touch: point.touch }); }, DOUBLE_TAP_MS) };
  }

  /** What a first real movement means. */
  function startMove(start, point) {
    if (on.canPan()) return 'pan';
    const isSideways = Math.abs(point.x - start.x) > Math.abs(point.y - start.y);
    if (!point.touch || !isSideways || !on.canScrub()) return 'ignore';
    forgetTap();
    on.onScrubStart();
    return 'scrub';
  }

  return Object.freeze({
    /** @param {Point} point */
    down(point) {
      points.set(point.id, { start: point, last: point });
      if (points.size === 1) { mode = 'press'; awaitHold(); return; }
      endHold();
      if (mode === 'scrub') on.onScrubEnd(true);
      forgetTap();
      mode = points.size === 2 && on.canPinch() ? 'pinch' : 'ignore';
    },
    /** @param {Point} point */
    move(point) {
      const known = points.get(point.id);
      if (!known) return;
      if (mode === 'pinch') {
        const before = pinchOf();
        points.set(point.id, { ...known, last: point });
        const after = pinchOf();
        on.onPinch(after.gap / before.gap, after.at);
        on.onPan(after.at.x - before.at.x, after.at.y - before.at.y);
        return;
      }
      if (mode === 'press' && Math.hypot(point.x - known.start.x, point.y - known.start.y) > SLOP_PX) mode = startMove(known.start, point);
      if (mode === 'pan') on.onPan(point.x - known.last.x, point.y - known.last.y);
      if (mode === 'scrub') on.onScrub((point.x - known.start.x) / Math.max(point.width, 1));
      points.set(point.id, { ...known, last: point });
    },
    /** @param {{ id: number }} point @param {boolean} [cancelled]  the browser took the touch over */
    up({ id }, cancelled = false) {
      const known = points.get(id);
      if (!known) return;
      points.delete(id);
      endHold();
      if (mode === 'press' && !cancelled) tapped(known.last);
      if (mode === 'scrub') on.onScrubEnd(cancelled);
      mode = points.size ? 'ignore' : 'idle'; // a finger left over from a pinch does nothing more
    },
    /** Forgets everything under way (the player closed). */
    reset() {
      forgetTap();
      endHold();
      if (mode === 'scrub') on.onScrubEnd(true);
      points.clear();
      mode = 'idle';
      chain = { side: 0, until: 0 };
    },
  });
}

/**
 * Feeds an element's pointer events to createGestures. Buttons inside it keep their own clicks.
 * @param {HTMLElement} node @param {Handlers} on @returns {{ reset: () => void }}
 */
export function attachGestures(node, on) {
  const gestures = createGestures(on);
  const pointOf = (e) => {
    const rect = node.getBoundingClientRect();
    return { id: e.pointerId, x: e.clientX - rect.left, y: e.clientY - rect.top, width: rect.width, touch: e.pointerType !== 'mouse' };
  };
  node.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest?.('button, select, input, a')) return;
    try { node.setPointerCapture(e.pointerId); } catch { /* the pointer is gone already */ }
    gestures.down(pointOf(e));
  });
  node.addEventListener('pointermove', (e) => gestures.move(pointOf(e)));
  node.addEventListener('pointerup', (e) => gestures.up(pointOf(e)));
  node.addEventListener('pointercancel', (e) => gestures.up(pointOf(e), true));
  // A long press on a phone would open the browser's own menu over the picture.
  node.addEventListener('contextmenu', (e) => { if (e.pointerType !== 'mouse') e.preventDefault(); });
  return Object.freeze({ reset: gestures.reset });
}
