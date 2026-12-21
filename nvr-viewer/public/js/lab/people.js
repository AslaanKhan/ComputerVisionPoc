// People, one track each, even in a crowd. The motion steps see three people at a turnstile as one
// moving area; the detector's close-ups see three people. Each person the detector finds is kept as
// a track of its own from look to look:
// - by where it should be now: its last box moved on by its recent speed (so crossing paths do not swap);
// - by box overlap with that predicted box (IoU);
// - and by a short-term look at its clothes (appearance.js): two people whose boxes cross keep their
//   own numbers when their colours differ, and someone hidden for a moment, or stepping out and back
//   in, gets their number back.
// A track also carries the face group its head was read as (linkFace), so a person can later be
// followed by their clothes when the face is not visible. Times are this page's clock (ms).
import { blendColors, colorSimilarity } from './appearance.js';
import { overlap } from './tracker.js';

const MIN_IOU = 0.1; // a detection this far from a track's predicted box may still be it…
const NEAR = 0.75; // …if its centre is within this many box sizes
const LOOKS_WEIGHT = 0.6; // how much clothes count next to overlap when choosing pairs
const LOOKS_NEUTRAL = 0.6; // clothes this alike neither help nor hurt
const LOOKS_DIFFERENT = 0.45; // clothes less alike than this: not the same person unless the boxes coincide
const SAME_BOX = 0.6;
const RETURN_DISTANCE = 0.25; // someone back after a gap: within this distance (0..1 of the frame)…
const RETURN_LOOKS = 0.7; // …and dressed this alike
const PREDICT_MS = 1000; // a track is moved on by its speed for at most this long
const SPEED_SMOOTH = 0.5;
const MIN_SPEED_GAP_MS = 30;
const MAX_SPEED_GAP_MS = 1500;
const MISS_GRACE_MS = 1500; // looked at and not found: dropped only after this long unseen (hidden behind someone)
const SURE = 0.85; // a person never seen moving is shown only when the detector is this sure (not a poster)
const MIN_STEP = 0.01;
const SMOOTH = 0.4;

const centre = (b) => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 });

/** Where a track should be at `now`: its last box moved on by its speed. */
export function predictBox(t, now) {
  const dt = Math.min(PREDICT_MS, Math.max(0, now - t.lastAt));
  return { x: t.x + t.vx * dt, y: t.y + t.vy * dt, w: t.w, h: t.h };
}

function pairScore(track, det, now) {
  const pred = predictBox(track, now);
  const iou = overlap(pred, det);
  const pc = centre(pred);
  const dc = centre(det);
  const near = Math.hypot(pc.x - dc.x, pc.y - dc.y) <= NEAR * Math.max(track.w, track.h);
  if (iou < MIN_IOU && !near) return null;
  const looks = colorSimilarity(track.colors, det.colors);
  if (looks !== null && looks < LOOKS_DIFFERENT && iou < SAME_BOX) return null;
  return iou + (looks === null ? 0 : LOOKS_WEIGHT * (looks - LOOKS_NEUTRAL));
}

function returnScore(track, det) {
  const looks = colorSimilarity(track.colors, det.colors);
  if (looks === null || looks < RETURN_LOOKS) return null;
  const a = centre(track);
  const b = centre(det);
  const d = Math.hypot(a.x - b.x, a.y - b.y);
  return d <= RETURN_DISTANCE ? looks - d : null;
}

/** Pairs (track index, detection index), best score first, each used once. */
function pairUp(tracks, dets, score) {
  const pairs = [];
  tracks.forEach((t, ti) => dets.forEach((d, di) => {
    const s = score(t, d);
    if (s !== null) pairs.push({ ti, di, s });
  }));
  pairs.sort((p, q) => q.s - p.s);
  const usedT = new Set();
  const usedD = new Set();
  const chosen = [];
  for (const p of pairs) {
    if (usedT.has(p.ti) || usedD.has(p.di)) continue;
    usedT.add(p.ti); usedD.add(p.di); chosen.push(p);
  }
  return chosen;
}

/** The face group read most often on this person (votes keyed by String(id), each keeping the id itself). */
const topGroup = (faces) => Object.values(faces).reduce((best, v) => (v.n > best.n ? v : best), { id: null, n: 0 }).id;

/**
 * @param {{ minScore?: number, keepMs?: number, minHits?: number, maxMisses?: number, trailLength?: number }} [options]
 *   minScore: a detection must be this sure to start a person (weaker ones only keep a person going);
 *   keepMs: a person not seen for this long is let go; maxMisses: looks that covered a person and
 *   did not find them before they are let go (after MISS_GRACE_MS)
 */
export function createPeopleTracker({ minScore = 0.5, keepMs = 6000, minHits = 2, maxMisses = 3, trailLength = 40 } = {}) {
  let tracks = [];
  let ended = [];
  let nextId = 1;

  const judge = (t) => ({ ...t, confirmed: t.hits >= minHits && (t.movingHits > 0 || t.bestScore >= SURE) });

  function seen(t, d, now) {
    const c = centre(d);
    const old = centre(t);
    const dt = now - t.lastAt;
    const fresh = dt >= MIN_SPEED_GAP_MS && dt <= MAX_SPEED_GAP_MS;
    const vx = fresh ? t.vx + ((c.x - old.x) / dt - t.vx) * SPEED_SMOOTH : 0;
    const vy = fresh ? t.vy + ((c.y - old.y) / dt - t.vy) * SPEED_SMOOTH : 0;
    const anchor = { x: t.anchor.x + (c.x - t.anchor.x) * SMOOTH, y: t.anchor.y + (c.y - t.anchor.y) * SMOOTH };
    const last = t.trail[t.trail.length - 1];
    const trail = Math.hypot(anchor.x - last.x, anchor.y - last.y) >= MIN_STEP ? [...t.trail, anchor].slice(-trailLength) : t.trail;
    return judge({
      ...t, x: d.x, y: d.y, w: d.w, h: d.h, vx, vy, lastAt: now, lastWall: d.wall ?? t.lastWall, hits: t.hits + 1, misses: 0,
      movingHits: t.movingHits + (d.moving ? 1 : 0), score: d.score, bestScore: Math.max(t.bestScore, d.score),
      colors: blendColors(t.colors, d.colors), anchor, trail,
    });
  }

  function born(d, now) {
    const c = centre(d);
    return judge({
      id: nextId++, x: d.x, y: d.y, w: d.w, h: d.h, vx: 0, vy: 0, firstAt: now, lastAt: now,
      firstWall: d.wall ?? null, lastWall: d.wall ?? null, hits: 1, misses: 0, movingHits: d.moving ? 1 : 0,
      score: d.score, bestScore: d.score, colors: d.colors ?? null, faces: {}, faceGroupId: null, anchor: c, trail: [c],
    });
  }

  const isGone = (t, now) => now - t.lastAt > keepMs || (t.misses >= maxMisses && now - t.lastAt > MISS_GRACE_MS);

  function letGo(now) {
    const gone = tracks.filter((t) => isGone(t, now));
    if (!gone.length) return;
    ended = [...ended, ...gone.filter((t) => t.confirmed)];
    tracks = tracks.filter((t) => !isGone(t, now));
  }

  /**
   * One look's people.
   * @param {Array<{ x: number, y: number, w: number, h: number, score: number, colors?: object | null,
   *   moving?: boolean, wall?: number }>} detections people found by this look (0..1 of the frame);
   *   moving: the box overlaps something layer 1 sees moving; wall: the wall-clock time, for saving
   * @param {{ now: number, looked?: (box: object) => boolean }} options looked: whether this look
   *   covered a place well enough that not finding a person there counts against them
   * @returns {ReadonlyArray<object>} the tracks
   */
  function update(detections, { now, looked = () => true }) {
    const first = pairUp(tracks, detections, (t, d) => pairScore(t, d, now));
    const takenT = new Set(first.map((p) => p.ti));
    const takenD = new Set(first.map((p) => p.di));
    // Someone back after being hidden or out of view: matched by clothes near where they were last seen.
    const restT = tracks.map((t, ti) => ({ t, ti })).filter(({ ti }) => !takenT.has(ti));
    const restD = detections.map((d, di) => ({ d, di })).filter(({ di }) => !takenD.has(di));
    const second = pairUp(restT.map((r) => r.t), restD.map((r) => r.d), returnScore)
      .map((p) => ({ ti: restT[p.ti].ti, di: restD[p.di].di }));
    const pairs = [...first, ...second];
    const matchOf = new Map(pairs.map((p) => [p.ti, p.di]));
    const used = new Set(pairs.map((p) => p.di));
    const updated = tracks.map((t, ti) => {
      if (matchOf.has(ti)) return seen(t, detections[matchOf.get(ti)], now);
      return looked(predictBox(t, now)) ? { ...t, misses: t.misses + 1 } : t;
    });
    const newcomers = detections.filter((d, di) => !used.has(di) && d.score >= minScore).map((d) => born(d, now));
    tracks = [...updated, ...newcomers].map((t) => Object.freeze(t));
    letGo(now);
    return tracks;
  }

  /** Lets go of people not seen for too long (call every frame; cheap). */
  function tick(now) { letGo(now); }

  /** Records that a face of group `groupId` was read on this person's head. */
  function linkFace(trackId, groupId) {
    tracks = tracks.map((t) => {
      if (t.id !== trackId) return t;
      const key = String(groupId);
      const faces = { ...t.faces, [key]: { id: groupId, n: (t.faces[key]?.n ?? 0) + 1 } };
      return Object.freeze({ ...t, faces, faceGroupId: topGroup(faces) });
    });
  }

  /** How many times face group `groupId` was read on this person. */
  const faceVotes = (t, groupId) => t.faces[String(groupId)]?.n ?? 0;

  /** People let go since the last call (confirmed ones only), for saving their sightings. */
  function takeEnded() {
    const out = ended;
    ended = [];
    return out;
  }

  return Object.freeze({
    update,
    tick,
    linkFace,
    takeEnded,
    faceVotes,
    /** The tracks with their boxes moved on to `now` (for drawing between looks). */
    list: (now) => tracks.map((t) => ({ ...t, ...predictBox(t, now) })),
    raw: () => tracks,
    /** Ends every person now (the camera is no longer watched). */
    endAll() { ended = [...ended, ...tracks.filter((t) => t.confirmed)]; tracks = []; },
    issued: () => nextId - 1,
  });
}

/**
 * The person whose head a face is: the face's centre inside the top part of the person's box. When
 * several fit (people overlapping), the one whose head position is nearest the face.
 * @param {{ x: number, y: number, w: number, h: number }} face 0..1
 * @param {ReadonlyArray<{ id: number, x: number, y: number, w: number, h: number }>} people
 * @returns {number | null} the person's track id
 */
export function personOfFace(face, people) {
  const fc = centre(face);
  let best = null;
  let bestD = Infinity;
  for (const p of people) {
    const top = p.y - 0.1 * p.h;
    const bottom = p.y + 0.35 * p.h;
    const inside = fc.x >= p.x - 0.1 * p.w && fc.x <= p.x + 1.1 * p.w && fc.y >= top && fc.y <= bottom;
    if (!inside || face.w > p.w * 1.2) continue;
    const head = { x: p.x + p.w / 2, y: p.y + 0.1 * p.h };
    const d = Math.hypot((fc.x - head.x) / p.w, (fc.y - head.y) / p.h);
    if (d < bestD) { best = p.id; bestD = d; }
  }
  return best;
}
