// Pure helpers for the marking page (mark.js): boxes are { x, y, w, h } in 0..1 of the frame.
import { iou, SAME_PLACE } from './scoring.js';

export const SUGGEST_FROM = 0.4;
const MIN_SIDE = 0.004; // a drag shorter than this is a click, not a box

/** The box between two points of a drag, or null when the drag is too small to be a box. */
export function boxFromDrag(a, b) {
  const x = Math.max(0, Math.min(a.x, b.x));
  const y = Math.max(0, Math.min(a.y, b.y));
  const w = Math.min(1, Math.max(a.x, b.x)) - x;
  const h = Math.min(1, Math.max(a.y, b.y)) - y;
  return w < MIN_SIDE || h < MIN_SIDE ? null : { x, y, w, h };
}

/** The index of the smallest box containing the point (small boxes sit inside big ones), or -1. */
export function boxAt(boxes, p) {
  let best = -1;
  boxes.forEach((b, i) => {
    const inside = p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
    if (inside && (best < 0 || b.w * b.h < boxes[best].w * boxes[best].h)) best = i;
  });
  return best;
}

/** Suggestions worth showing: sure enough, and not already marked (same kind, same place). */
export function freshSuggestions(guesses, marks, minScore = SUGGEST_FROM) {
  return guesses.filter((g) => g.score >= minScore && !marks.some((m) => m.label === g.label && iou(m, g) >= SAME_PLACE));
}

/** The kinds scored in a frame: as typed ("person, chair"), or else the kinds marked. */
export function checkedKinds(text, marks) {
  const typed = String(text || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return [...new Set(typed.length ? typed : marks.map((m) => m.label))];
}

/** A mark as saved: kind and box only, rounded to 4 places. */
export function cleanMark({ label, x, y, w, h }) {
  const r = (v) => Math.round(v * 1e4) / 1e4;
  return { label: String(label).trim().toLowerCase(), x: r(x), y: r(y), w: r(w), h: r(h) };
}
