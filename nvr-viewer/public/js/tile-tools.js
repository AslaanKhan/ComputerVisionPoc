import { el } from './dom.js';
import { icon } from './icons.js';

/**
 * Tools on a camera tile that do not rebuild it: zoom into the picture, sound on/off and the
 * move pad for cameras with a motor. Each works on the tile in place, so live video keeps playing.
 */

const MAX_ZOOM = 8;
const ZOOM_STEP = 1.25;
/** While a move button is held, the move is repeated this often (the server stops it otherwise). */
const PTZ_REPEAT_MS = 450;

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

/**
 * Zoom into the picture: the wheel or two fingers zoom towards where they are, dragging moves around a zoomed
 * picture, and the badge (or zoomBy(…)) changes it. Works for every camera; nothing is sent to it.
 * Also used by the recordings player, whose picture is another element (`media`).
 * @param {HTMLElement} tile  the box the picture fills (it must clip what overflows)
 * @param {{ media?: string, ownDrag?: boolean }} [opts]  selector of the picture element(s) inside it;
 *   ownDrag: false when the caller moves the zoomed picture itself (panBy), e.g. with its own gestures
 * @returns {{ zoomBy: (factor: number, at?: { x: number, y: number }) => void, panBy: (dx: number, dy: number) => void,
 *   refresh: () => void, reset: () => void, scale: () => number }}  refresh: a new picture element takes the zoom
 */
export function attachPictureZoom(tile, { media = '.tile-video', ownDrag = true } = {}) {
  let z = { s: 1, x: 0, y: 0 }; // scale, and the picture's top-left offset in px
  const badge = el('button', {
    className: 'tile-zoom', attrs: { type: 'button', title: 'Back to the whole picture', hidden: '' },
    on: { click: (e) => { e.stopPropagation(); reset(); }, dblclick: (e) => e.stopPropagation() },
  });

  function apply() {
    tile.querySelectorAll(media).forEach((m) => {
      m.style.transform = z.s === 1 ? '' : `translate(${z.x}px, ${z.y}px) scale(${z.s})`;
    });
    const zoomed = z.s > 1;
    tile.classList.toggle('zoomed', zoomed);
    // A zoomed tile is dragged to look around, not to rearrange the wall.
    if (tile.dataset.draggable === undefined) tile.dataset.draggable = tile.getAttribute('draggable') ?? '';
    if (zoomed) tile.setAttribute('draggable', 'false');
    else if (tile.dataset.draggable) tile.setAttribute('draggable', tile.dataset.draggable);
    badge.hidden = !zoomed;
    badge.replaceChildren(icon('arrow-counter-clockwise', { size: 12 }), `${z.s.toFixed(1)}×`);
  }

  /** Keeps the zoomed picture covering the whole tile. */
  const bound = (next) => {
    const { width, height } = tile.getBoundingClientRect();
    return { s: next.s, x: clamp(next.x, width - width * next.s, 0), y: clamp(next.y, height - height * next.s, 0) };
  };

  /** Zooms by a factor around a point of the tile (its centre by default). */
  function zoomBy(factor, at) {
    const rect = tile.getBoundingClientRect();
    const px = at ? at.x - rect.left : rect.width / 2;
    const py = at ? at.y - rect.top : rect.height / 2;
    const s = clamp(z.s * factor, 1, MAX_ZOOM);
    // The point under the pointer stays where it is.
    const mx = (px - z.x) / z.s;
    const my = (py - z.y) / z.s;
    z = s === 1 ? { s: 1, x: 0, y: 0 } : bound({ s, x: px - mx * s, y: py - my * s });
    apply();
  }

  function reset() { z = { s: 1, x: 0, y: 0 }; apply(); }

  function panBy(dx, dy) {
    if (z.s === 1) return;
    z = bound({ s: z.s, x: z.x + dx, y: z.y + dy });
    apply();
  }

  tile.addEventListener('wheel', (e) => {
    if (!tile.querySelector(media) || e.ctrlKey) return;
    e.preventDefault();
    zoomBy(e.deltaY < 0 ? ZOOM_STEP : 1 / ZOOM_STEP, { x: e.clientX, y: e.clientY });
  }, { passive: false });

  /** Fingers (or the mouse) held on the picture, by pointer: where each is now. */
  const held = new Map();
  /** The middle of what is held, and how far apart two fingers are (0 for one). */
  const gripOf = () => {
    const [a, b = a] = [...held.values()];
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, gap: Math.hypot(a.x - b.x, a.y - b.y) };
  };

  tile.addEventListener('pointerdown', (e) => {
    if (!ownDrag || e.button !== 0 || e.target.closest('button')) return;
    if (z.s === 1 && e.pointerType !== 'touch') return; // a whole picture is not dragged; a finger may start a pinch
    if (e.isPrimary) held.clear(); // a first finger: whatever was left from before is long gone
    held.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (z.s === 1 && held.size < 2) return;
    held.forEach((_at, id) => { try { tile.setPointerCapture(id); } catch { /* that finger has just left */ } });
    tile.classList.add('panning');
  });
  tile.addEventListener('pointermove', (e) => {
    if (!held.has(e.pointerId)) return;
    const before = gripOf();
    held.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const after = gripOf();
    if (before.gap && after.gap) zoomBy(after.gap / before.gap, after);
    panBy(after.x - before.x, after.y - before.y);
  });
  const letGo = (e) => {
    if (!held.delete(e.pointerId) || held.size) return;
    tile.classList.remove('panning');
  };
  tile.addEventListener('pointerup', letGo);
  tile.addEventListener('pointercancel', letGo);

  tile.append(badge);
  apply();
  return { zoomBy, panBy, refresh: apply, reset, scale: () => z.s };
}

/**
 * Mutes every live player except the one whose sound is on. Players are same-origin frames, so
 * their <video> can be reached; a player not ready yet is muted when it is (see grid.js).
 * @param {HTMLElement} container @param {string} soundKey  refKey of the tile with sound, or ''
 */
export function applySound(container, soundKey) {
  container.querySelectorAll('.tile').forEach((tile) => {
    const on = Boolean(soundKey) && tile.dataset.refKey === soundKey;
    tile.classList.toggle('sound-on', on);
    const button = tile.querySelector('.tile-sound');
    if (button) {
      button.setAttribute('aria-pressed', String(on));
      button.title = on ? 'Turn the sound off' : 'Turn the sound on (other cameras go quiet)';
      button.replaceChildren(icon(on ? 'speaker-high' : 'speaker-slash', { size: 14 }), el('span', { text: on ? 'Sound on' : 'Sound' }));
      button.dataset.icon = on ? 'speaker-high' : 'speaker-slash';
      button.dataset.urgent = on ? '1' : ''; // the camera you are listening to keeps its Sound button in view
    }
    let video = null;
    try { video = tile.querySelector('iframe.tile-video')?.contentDocument?.querySelector('video') ?? null; } catch { video = null; }
    if (!video) return;
    video.muted = !on;
    if (on) video.volume = 1;
  });
}

/**
 * The one move button being held, page-wide. A held button can be taken out of the page (its tile is
 * redrawn, the pad closes) without seeing its pointerup; the page then still ends the hold.
 */
let activeHold = null;
let activeButton = null;

/** Ends any held move (and tells the camera to stop). Safe to call at any time. */
export function stopHeldMove() {
  activeHold?.();
}

/** Ends the held move when its button has left the page (its tile was redrawn or the pad closed). */
export function stopHeldMoveIfGone() {
  if (activeButton && !activeButton.isConnected) stopHeldMove();
}

if (typeof window !== 'undefined') {
  for (const type of ['pointerup', 'pointercancel', 'blur', 'pagehide']) window.addEventListener(type, stopHeldMove);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopHeldMove(); });
}

/**
 * A button that keeps a camera moving while it is held (mouse, touch or keyboard).
 * @param {string} iconName @param {string} label @param {{ pan: number, tilt: number, zoom: number }} vector
 * @param {(vector: object|null) => void} send  null stops
 */
function holdButton(iconName, label, vector, send) {
  let timer = null;
  let button = null;
  const stop = () => {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
    if (activeHold === stop) { activeHold = null; activeButton = null; }
    send(null);
  };
  const start = () => {
    if (timer) return;
    stopHeldMove(); // only one camera moves at a time
    activeHold = stop;
    activeButton = button;
    send(vector);
    timer = setInterval(() => (button?.isConnected ? send(vector) : stop()), PTZ_REPEAT_MS);
  };
  button = el('button', {
    className: 'ptz-btn', attrs: { type: 'button', title: label, 'aria-label': label },
    on: {
      pointerdown: (e) => { e.preventDefault(); e.stopPropagation(); e.currentTarget.setPointerCapture(e.pointerId); start(); },
      pointerup: stop, pointercancel: stop, lostpointercapture: stop,
      keydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && !e.repeat) { e.preventDefault(); start(); } },
      keyup: (e) => { if (e.key === 'Enter' || e.key === ' ') stop(); },
      blur: stop,
      click: (e) => e.stopPropagation(),
      dblclick: (e) => e.stopPropagation(),
    },
  }, [icon(iconName, { size: 16 })]);
  return button;
}

/**
 * The move pad for a camera with a motor: hold an arrow to turn, + and − to zoom.
 * @param {{ move: boolean, zoom: boolean }} caps @param {(vector: object|null) => void} send
 * @param {() => void} onClose
 */
export function ptzPad(caps, send, onClose) {
  const arrow = (iconName, label, pan, tilt) => (caps.move ? holdButton(iconName, label, { pan, tilt, zoom: 0 }, send) : el('span'));
  return el('div', { className: 'tile-ptz', attrs: { role: 'group', 'aria-label': 'Move the camera' }, on: { click: (e) => e.stopPropagation(), dblclick: (e) => e.stopPropagation() } }, [
    el('div', { className: 'ptz-pad' }, [
      el('span'), arrow('caret-up', 'Turn up', 0, 1), el('span'),
      arrow('caret-left', 'Turn left', -1, 0),
      el('button', { className: 'ptz-btn ptz-close', attrs: { type: 'button', title: 'Close the move pad', 'aria-label': 'Close the move pad' }, on: { click: (e) => { e.stopPropagation(); onClose(); } } }, [icon('x', { size: 14 })]),
      arrow('caret-right', 'Turn right', 1, 0),
      el('span'), arrow('caret-down', 'Turn down', 0, -1), el('span'),
    ]),
    caps.zoom ? el('div', { className: 'ptz-zoom' }, [
      holdButton('magnifying-glass-plus', 'Zoom in (camera)', { pan: 0, tilt: 0, zoom: 1 }, send),
      holdButton('magnifying-glass-minus', 'Zoom out (camera)', { pan: 0, tilt: 0, zoom: -1 }, send),
    ]) : null,
  ]);
}
