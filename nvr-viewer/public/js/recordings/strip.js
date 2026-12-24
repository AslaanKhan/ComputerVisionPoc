// The moving timeline of the full-screen player. The moment being played stays under the line in
// the middle; dragging the strip moves through time and letting go plays from there, a click plays
// from the moment clicked, the wheel (or two fingers) shows more or less time. For a download two
// handles mark the part to save. Drawn on a canvas: it moves with every frame of a drag.
import { el } from '../dom.js';
import { timeOfDay, longDate, dateOf, DAY_SECS } from './clock.js';
import { DEFAULT_SPAN, edges, secsAt, ticks, xOf, zoomedSpan } from './strip-model.js';

const SLOP_PX = 6;
/** A handle is taken from this far away. */
const HANDLE_REACH_PX = 24;
const HANDLE_PX = 12;
/** A finger pulled this far above the strip moves through time this much slower. */
const FINE_ABOVE_PX = 36;
const FINE_SHARE = 0.15;
const WHEEL_ZOOM = 1.25;
const TICK_TOP = 15;
const BAR = Object.freeze({ top: 24, bottom: 8 });
const TYPE_ORDER = Object.freeze(['continuous', 'manual', 'other', 'motion', 'event', 'alarm']);
const COLOURS = Object.freeze({
  text: '--strip-text', faint: '--strip-faint', empty: '--strip-empty', recorded: '--strip-recorded', motion: '--strip-motion',
  event: '--strip-event', alarm: '--strip-alarm', bookmark: '--strip-bookmark', line: '--strip-line', range: '--strip-range',
});
const TYPE_COLOUR = Object.freeze({ motion: 'motion', event: 'event', alarm: 'alarm' });
const MARK_COLOUR = Object.freeze({ motion: 'motion', smart: 'event', alarm: 'alarm' });

/** @typedef {{ from: number, to: number }} Range  clock seconds */

/**
 * @param {{ data: (secs: number) => import('./day-source.js').DayData, limit: () => number,
 *   onView: (view: { from: number, to: number }) => void, onSlide: (secs: number|null) => void,
 *   onPick: (secs: number) => void, onHover: (at: { secs: number, x: number }|null) => void, onRange: (range: Range) => void }} deps
 *   data: what is known around a moment; limit: the latest moment there is (now); onView: the days
 *   on the strip may need reading; onHover: the moment under the mouse, null when it leaves; onSlide: the moment under the line while dragging, null when it ends
 */
export function createStrip({ data, limit, onView, onSlide, onPick, onHover, onRange }) {
  const canvas = el('canvas', {
    className: 'rec-strip',
    attrs: { role: 'slider', tabindex: '0', 'aria-label': 'Timeline: drag to move through time, arrow keys to skip', 'aria-valuemin': '0', 'aria-valuemax': String(DAY_SECS - 1) },
  });
  let centre = 0;
  let span = DEFAULT_SPAN;
  /** @type {Range|null} */
  let range = null;
  let frame = 0;
  /** pointer id -> x now; more than one is a pinch */
  const fingers = new Map();
  let drag = null; // { kind: 'move'|'from'|'to', x0, lastX, centre0, moved }

  const width = () => canvas.clientWidth || 1;
  const view = () => ({ centre, span, width: width() });

  function draw() {
    frame = 0;
    const ctx = canvas.getContext?.('2d');
    const w = canvas.clientWidth;
    const h = canvas.clientHeight;
    if (!ctx || !w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const style = getComputedStyle(canvas);
    const colour = Object.fromEntries(Object.entries(COLOURS).map(([k, name]) => [k, style.getPropertyValue(name).trim() || '#888']));
    const now = view();
    const height = h - BAR.top - BAR.bottom;
    const block = (from, to, fill, top = BAR.top, tall = height, least = 1) => {
      const left = xOf(now, from);
      const right = Math.max(xOf(now, to), left + least);
      if (right < 0 || left > w) return;
      ctx.fillStyle = fill;
      ctx.fillRect(Math.max(left, -1), top, Math.min(right, w + 1) - Math.max(left, -1), tall);
    };
    const { spans, events, bookmarks } = data(centre);
    block(edges(now).from, Math.min(edges(now).to, limit()), colour.empty);
    [...spans].sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type)).forEach((s) => {
      const special = TYPE_COLOUR[s.type];
      block(s.start, s.end, colour[special ?? 'recorded'], special ? BAR.top + height * 0.5 : BAR.top, special ? height * 0.5 : height);
    });
    events.forEach((e) => block(e.start, e.end ?? e.start, colour[MARK_COLOUR[e.category] ?? 'faint'], BAR.top + height * 0.68, height * 0.32, 3));
    bookmarks.forEach((b) => block(b.start, b.end ?? b.start, colour.bookmark, BAR.top - 4, 6, 6));

    ctx.font = `11px ${style.fontFamily || 'sans-serif'}`;
    ctx.textAlign = 'center';
    ticks(now).forEach((at) => {
      const x = Math.round(xOf(now, at)) + 0.5;
      const isMidnight = at % DAY_SECS === 0;
      ctx.fillStyle = isMidnight ? colour.text : colour.faint;
      ctx.fillText(isMidnight ? longDate(dateOf(at)) : timeOfDay(at).slice(0, at % 60 ? 8 : 5), x, TICK_TOP - 3);
      ctx.fillRect(x - 0.5, TICK_TOP + 2, 1, 5);
    });
    if (range) drawRange(ctx, now, colour, h);
    ctx.fillStyle = colour.line;
    ctx.fillRect(Math.round(w / 2) - 1, TICK_TOP + 2, 2, h - TICK_TOP - 2);
  }

  function drawRange(ctx, now, colour, h) {
    const left = xOf(now, range.from);
    const right = xOf(now, range.to);
    ctx.save();
    ctx.fillStyle = colour.range;
    ctx.globalAlpha = 0.28;
    ctx.fillRect(left, BAR.top, right - left, h - BAR.top - BAR.bottom);
    ctx.globalAlpha = 1;
    [left - HANDLE_PX, right].forEach((x) => {
      ctx.beginPath();
      ctx.roundRect(x, BAR.top - 5, HANDLE_PX, h - BAR.top - BAR.bottom + 10, 4);
      ctx.fill();
    });
    ctx.fillStyle = '#fff';
    [left - HANDLE_PX / 2, right + HANDLE_PX / 2].forEach((x) => ctx.fillRect(x - 1, h / 2 - 2, 2, 14));
    ctx.restore();
  }

  const redraw = () => { frame ||= requestAnimationFrame(draw); };
  /** The days on the strip are asked for, and it is drawn again. */
  const changed = () => { onView(edges(view())); redraw(); };

  function describe() {
    canvas.setAttribute('aria-valuenow', String(Math.floor(centre) % DAY_SECS));
    canvas.setAttribute('aria-valuetext', `${timeOfDay(centre)}, ${longDate(dateOf(centre))}`);
  }

  const localX = (e) => e.clientX - canvas.getBoundingClientRect().left;

  /** Which handle is under a point: the nearer one within reach. */
  function handleAt(x) {
    if (!range) return null;
    const far = [['from', Math.abs(x - xOf(view(), range.from) + HANDLE_PX / 2)], ['to', Math.abs(x - xOf(view(), range.to) - HANDLE_PX / 2)]];
    const [kind, gap] = far[0][1] <= far[1][1] ? far[0] : far[1];
    return gap <= HANDLE_REACH_PX ? kind : null;
  }

  const gapOf = () => { const [a, b] = [...fingers.values()]; return Math.max(1, Math.abs(a - b)); };

  function zoomTo(next) { span = next; changed(); }

  function endSlide(pick) {
    const was = drag;
    drag = null;
    canvas.classList.remove('rec-strip-held');
    if (was?.kind !== 'move' || !was.moved) return;
    onSlide(null);
    if (pick) onPick(Math.round(centre));
    else { centre = was.centre0; changed(); }
  }

  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* the pointer is gone already */ }
    fingers.set(e.pointerId, localX(e));
    if (fingers.size > 1) { endSlide(false); return; }
    onHover(null);
    drag = { kind: handleAt(localX(e)) ?? 'move', x0: localX(e), lastX: localX(e), centre0: centre, moved: false };
    canvas.classList.add('rec-strip-held');
  });
  canvas.addEventListener('pointermove', (e) => {
    if (!fingers.has(e.pointerId)) {
      if (e.pointerType === 'mouse') onHover({ secs: Math.min(limit(), Math.round(secsAt(view(), localX(e)))), x: localX(e) });
      return;
    }
    const x = localX(e);
    if (fingers.size === 2) {
      const before = gapOf();
      fingers.set(e.pointerId, x);
      zoomTo(zoomedSpan(span, gapOf() / before));
      return;
    }
    fingers.set(e.pointerId, x);
    if (!drag) return;
    if (!drag.moved && Math.abs(x - drag.x0) <= SLOP_PX) return;
    drag.moved = true;
    if (drag.kind === 'move') {
      const isFine = e.clientY < canvas.getBoundingClientRect().top - FINE_ABOVE_PX;
      centre = Math.min(limit(), centre - ((x - drag.lastX) / width()) * span * (isFine ? FINE_SHARE : 1));
      drag.lastX = x;
      onSlide(Math.round(centre));
      describe();
      changed();
      return;
    }
    const at = Math.min(limit(), Math.round(secsAt(view(), x)));
    onRange(drag.kind === 'from' ? { from: Math.min(at, range.to - 1), to: range.to } : { from: range.from, to: Math.max(at, range.from + 1) });
  });
  const lift = (e, cancelled) => {
    if (!fingers.delete(e.pointerId) || !drag) return;
    if (!drag.moved && drag.kind === 'move' && !cancelled) {
      drag = null;
      canvas.classList.remove('rec-strip-held');
      onPick(Math.min(limit(), Math.round(secsAt(view(), localX(e)))));
      return;
    }
    endSlide(!cancelled);
  };
  canvas.addEventListener('pointerup', (e) => lift(e, false));
  canvas.addEventListener('pointercancel', (e) => lift(e, true));
  canvas.addEventListener('pointerleave', () => onHover(null));
  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    zoomTo(zoomedSpan(span, e.deltaY < 0 ? WHEEL_ZOOM : 1 / WHEEL_ZOOM));
  }, { passive: false });
  const resizes = typeof ResizeObserver === 'function' ? new ResizeObserver(changed) : null;
  resizes?.observe(canvas);

  return Object.freeze({
    element: canvas,
    /** Where playback is; left alone while a person is dragging. @param {number} secs */
    setTime(secs) {
      if (drag?.moved && drag.kind === 'move') return;
      centre = secs;
      describe();
      changed();
    },
    /** Shows a moment without playing it (sliding on the picture). @param {number} secs */
    preview(secs) { centre = secs; changed(); },
    /** @param {number} factor  above 1 shows less time, closer */
    zoomBy: (factor) => zoomTo(zoomedSpan(span, factor)),
    /** Shows at least this many seconds. @param {number} secs */
    showAtLeast(secs) { if (span < secs) zoomTo(zoomedSpan(secs, 1)); },
    /** @param {Range|null} next */
    setRange(next) { range = next; redraw(); },
    redraw,
    destroy() { resizes?.disconnect(); if (frame) cancelAnimationFrame(frame); },
  });
}
