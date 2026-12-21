// The room inventory: what is in view and stays put (chairs, desks, monitors, frames, a person asleep),
// from scans of the clean still picture every half minute or so. Each scan's answers are matched to
// the things already listed, so a thing keeps its place in the list and its box stays steady; a thing
// missing from one scan is kept once more before it is dropped (it may only have been hidden).
// No "evidence over time" here: scans of a still room are near copies of each other, so a mistake in
// one comes back in the next. Instead one look must be sure enough (`showScore`), a cut-off chosen
// by scoring against marked test frames.
import { overlap } from './tracker.js';

export const SHOW_SCORE = 0.45;
const SAME_PLACE = 0.4; // boxes of one kind overlapping this much (IoU) between scans are the same thing
const KEEP_MISSED_SCANS = 1;
const BOX_WEIGHT = 0.5; // a new scan moves a listed box halfway: steady, but follows a moved chair

/**
 * @typedef {{ id: number, label: string, score: number, x: number, y: number, w: number, h: number,
 *   scans: number, missedScans: number }} Item
 */

const blend = (a, b) => a + (b - a) * BOX_WEIGHT;

/** @param {{ showScore?: number }} [options] */
export function createInventory({ showScore = SHOW_SCORE } = {}) {
  let items = [];
  let nextId = 1;

  /**
   * @param {Array<{ label: string, score: number, x: number, y: number, w: number, h: number }>} detections one scan
   * @returns {Item[]} the inventory after this scan
   */
  function update(detections) {
    const sure = detections.filter((d) => d.score >= showScore).sort((a, b) => b.score - a.score);
    const used = new Set();
    const seen = [];
    for (const d of sure) {
      let best = -1;
      let bestOverlap = SAME_PLACE;
      items.forEach((it, i) => {
        if (used.has(i) || it.label !== d.label) return;
        const o = overlap(it, d);
        if (o >= bestOverlap) { best = i; bestOverlap = o; }
      });
      if (best < 0) {
        seen.push(Object.freeze({ id: nextId++, label: d.label, score: d.score, x: d.x, y: d.y, w: d.w, h: d.h, scans: 1, missedScans: 0 }));
        continue;
      }
      used.add(best);
      const it = items[best];
      seen.push(Object.freeze({
        ...it, score: d.score, x: blend(it.x, d.x), y: blend(it.y, d.y), w: blend(it.w, d.w), h: blend(it.h, d.h),
        scans: it.scans + 1, missedScans: 0,
      }));
    }
    const kept = items
      .filter((_, i) => !used.has(i))
      .map((it) => Object.freeze({ ...it, missedScans: it.missedScans + 1 }))
      .filter((it) => it.missedScans <= KEEP_MISSED_SCANS);
    items = [...seen, ...kept].sort((a, b) => a.id - b.id);
    return items;
  }

  return Object.freeze({
    update,
    items: () => items,
    reset: () => { items = []; },
  });
}
