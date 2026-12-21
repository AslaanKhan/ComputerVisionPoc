// Object tracking: keeps the same number on the same thing from one frame to the next.
// Each new set of boxes (moving areas, or identified objects) is matched to the tracks already known:
// first by how much the boxes overlap, then by how close their centres are. A box with no match
// starts a new track; a track with no box for a while is dropped. Boxes are in 0..1 coordinates,
// so it does not matter what size the frame was analysed at.
//
// Identified things also build up evidence over time (evidence.js): a track is `confirmed` only once
// one kind has enough evidence, and its label is the kind with the most. A thing the detector calls
// "person" on one look and "cat" on the next stays one track, and the evidence decides.
import { addMiss, addSighting, certainty, MIN_SIGHTINGS, SHOW_AT, strongest } from './evidence.js';

/**
 * @typedef {{ x: number, y: number, w: number, h: number, label?: string, score?: number,
 *   items?: ReadonlyArray<string> }} Box
 * @typedef {{ id: number, x: number, y: number, w: number, h: number, label: string, score: number,
 *   items: ReadonlyArray<string>, age: number, missed: number, hits: number, confirmed: boolean,
 *   evidence: Readonly<Record<string, number>>, trail: ReadonlyArray<{ x: number, y: number }> }} Track
 *   score: for identified things, how sure the evidence has made us (0..1).
 */

const MIN_OVERLAP = 0.2;
const CROSS_KIND_OVERLAP = 0.5; // a detection of another kind joins a track only when it covers the same place
const DROP_AT = -1; // a track whose every kind has fallen this low is forgotten
// The path only grows when the centre has really moved: a still thing's box wobbles a little from
// look to look, and adding every wobble draws a scribble instead of a path.
const MIN_STEP = 0.02;
// A moving area changes shape every frame (arms, legs, a shadow joining in), so its centre jumps about.
// The path follows a smoothed point instead: each sighting moves it this share of the way.
const SMOOTH = 0.3;

/** Intersection over union of two boxes (0: apart, 1: the same box). */
export function overlap(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const shared = w * h;
  return shared / (a.w * a.h + b.w * b.h - shared);
}

const centre = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
const distance = (a, b) => Math.hypot(centre(a).x - centre(b).x, centre(a).y - centre(b).y);
const sameKind = (track, box) => !box.label || !track.label || box.label === track.label;
const scored = (track) => Object.keys(track.evidence).length > 0;

/** Label, sureness and confirmation from a track's evidence (or from its sightings, for unscored boxes). */
function judge(track, minHits) {
  if (!scored(track)) return { ...track, confirmed: track.hits >= minHits };
  const best = strongest(track.evidence);
  return {
    ...track, label: best.label, score: certainty(best.total),
    confirmed: track.hits >= MIN_SIGHTINGS && best.total >= SHOW_AT,
  };
}

/**
 * @param {{ maxMissed?: number, maxDistance?: number, trailLength?: number, minHits?: number }} [options]
 *   maxMissed: updates a track may go without a box; maxDistance: furthest centre jump (0..1);
 *   minHits: for boxes without a score (moving areas), sightings before a track is `confirmed`.
 */
export function createTracker({ maxMissed = 6, maxDistance = 0.12, trailLength = 40, minHits = 1 } = {}) {
  let tracks = [];
  let nextId = 1;

  /** Pairs of (track, box): same kind first, then by best overlap, then by nearest centre. */
  function match(boxes) {
    const pairs = [];
    tracks.forEach((t, ti) => boxes.forEach((b, bi) => {
      const o = overlap(t, b);
      const d = distance(t, b);
      const same = sameKind(t, b);
      const near = same ? (o >= MIN_OVERLAP || d <= maxDistance) : b.score !== undefined && o >= CROSS_KIND_OVERLAP;
      if (near) pairs.push({ ti, bi, o, d, same });
    }));
    pairs.sort((p, q) => (Number(q.same) - Number(p.same)) || (q.o - p.o) || (p.d - q.d));
    const usedT = new Set();
    const usedB = new Set();
    const chosen = [];
    for (const p of pairs) {
      if (usedT.has(p.ti) || usedB.has(p.bi)) continue;
      usedT.add(p.ti); usedB.add(p.bi); chosen.push(p);
    }
    return { chosen, usedB };
  }

  function seen(t, b) {
    const c = centre(b);
    const anchor = { x: t.anchor.x + (c.x - t.anchor.x) * SMOOTH, y: t.anchor.y + (c.y - t.anchor.y) * SMOOTH };
    const last = t.trail[t.trail.length - 1];
    const trail = Math.hypot(anchor.x - last.x, anchor.y - last.y) >= MIN_STEP ? [...t.trail, anchor].slice(-trailLength) : t.trail;
    const evidence = b.score === undefined ? t.evidence : addSighting(t.evidence, b.label, b.score);
    return judge({
      ...t, x: b.x, y: b.y, w: b.w, h: b.h, label: b.label ?? t.label, items: b.items ?? [],
      evidence, age: t.age + 1, missed: 0, hits: t.hits + 1, anchor, trail,
    }, minHits);
  }

  function born(b) {
    return judge({
      id: nextId++, x: b.x, y: b.y, w: b.w, h: b.h, label: b.label ?? '', score: b.score ?? 0, items: b.items ?? [],
      evidence: b.score === undefined ? {} : addSighting({}, b.label, b.score),
      age: 1, missed: 0, hits: 1, anchor: centre(b), trail: [centre(b)],
    }, minHits);
  }

  /**
   * @param {Box[]} boxes the things found in this frame or look
   * @param {{ looked?: (track: Track) => boolean }} [options] whether this look covered a track well
   *   enough that not finding it counts against it (default: every track was covered)
   * @returns {Track[]} tracks seen in this frame or recently
   */
  function update(boxes, { looked = () => true } = {}) {
    const { chosen, usedB } = match(boxes);
    const updated = tracks.map((t, ti) => {
      const hit = chosen.find((p) => p.ti === ti);
      if (hit) return Object.freeze(seen(t, boxes[hit.bi]));
      const evidence = scored(t) && looked(t) ? addMiss(t.evidence) : t.evidence;
      return Object.freeze(judge({ ...t, evidence, missed: t.missed + 1 }, minHits));
    });
    const kept = updated.filter((t) => t.missed <= maxMissed && !(scored(t) && strongest(t.evidence).total <= DROP_AT));
    tracks = [...kept, ...boxes.filter((_, bi) => !usedB.has(bi)).map((b) => Object.freeze(born(b)))];
    return tracks;
  }

  return Object.freeze({
    update,
    reset: () => { tracks = []; },
    /** Numbers handed out so far (each new thing gets the next one). */
    issued: () => nextId - 1,
  });
}
