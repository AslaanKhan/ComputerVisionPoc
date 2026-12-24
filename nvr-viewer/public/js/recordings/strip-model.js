// The moving timeline of the full-screen player, as plain arithmetic (no DOM): the moment being
// played stays in the middle, and the strip shows `span` seconds around it.
import { DAY_SECS, dateOf } from './clock.js';

export const MIN_SPAN = 120;
export const MAX_SPAN = DAY_SECS;
export const DEFAULT_SPAN = 3600;
/** Time labels are never closer together than this. */
const MIN_LABEL_PX = 76;
const TICK_STEPS = Object.freeze([10, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 3 * 3600, 6 * 3600]);

const clamp = (n, lo, hi) => Math.min(Math.max(n, lo), hi);

/** @typedef {{ centre: number, span: number, width: number }} View  clock seconds, seconds shown, pixels */

/** Where a moment is on the strip, in px. @param {View} view @param {number} secs */
export const xOf = ({ centre, span, width }, secs) => width / 2 + ((secs - centre) / span) * width;

/** The moment under a point of the strip. @param {View} view @param {number} x */
export const secsAt = ({ centre, span, width }, x) => centre + ((x - width / 2) / Math.max(width, 1)) * span;

/** The seconds shown after zooming by a factor (above 1 is closer). */
export const zoomedSpan = (span, factor) => clamp(span / factor, MIN_SPAN, MAX_SPAN);

/** The first and last moment on the strip. @param {View} view */
export const edges = ({ centre, span }) => ({ from: centre - span / 2, to: centre + span / 2 });

/** The days (YYYY-MM-DD) between two moments, both included. */
export function datesBetween(from, to) {
  const dates = [];
  for (let at = Math.floor(from / DAY_SECS) * DAY_SECS; at <= to; at += DAY_SECS) dates.push(dateOf(at));
  return dates;
}

/** Seconds between two time labels, so they stay readable at this width. */
export function tickStep(span, width) {
  const perPx = span / Math.max(width, 1);
  return TICK_STEPS.find((s) => s / perPx >= MIN_LABEL_PX) ?? TICK_STEPS[TICK_STEPS.length - 1];
}

/** The moments that get a label. @param {View} view @returns {number[]} */
export function ticks(view) {
  const step = tickStep(view.span, view.width);
  const { from, to } = edges(view);
  const out = [];
  for (let at = Math.ceil(from / step) * step; at <= to; at += step) out.push(at);
  return out;
}

/** An event this close to where playback is counts as the one being watched. */
const SAME_EVENT_SECS = 8;

/**
 * The event after (1) or before (-1) a moment, or null.
 * @param {{ start: number }[]} events @param {number} at @param {1|-1} direction
 */
export function eventBeside(events, at, direction) {
  const sorted = [...events].sort((a, b) => a.start - b.start);
  return (direction > 0
    ? sorted.find((e) => e.start > at + SAME_EVENT_SECS)
    : sorted.findLast((e) => e.start < at - SAME_EVENT_SECS)) ?? null;
}

/** "+0:45" / "−12:05": how far a slide has gone. @param {number} secs */
export function offsetText(secs) {
  const s = Math.abs(Math.round(secs));
  const two = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${secs < 0 ? '−' : '+'}${h ? `${h}:${two(m)}` : m}:${two(s % 60)}`;
}
