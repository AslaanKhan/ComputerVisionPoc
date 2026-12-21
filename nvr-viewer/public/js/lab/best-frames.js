// The sharpest recent frames of each person. Every video frame each followed person is scored for
// sharpness (sharpness.js); this keeps only the few best of the last second per person, so a face read
// or a picture can use the sharpest recent frame instead of whatever frame is current. Entries carry
// a picture (an ImageBitmap) that belongs to this ring: whatever an offer or a clean-up lets go is
// handed back to the caller to close, so nothing leaks and nothing is closed twice.
// Also here: picking a few pictures spread in time (and across face angles) from many candidates.

/**
 * @typedef {{ seq: number, at: number, sharpness: number }} Scored a frame of one person: its number,
 *   when it was shown (page clock, ms) and its sharpness; entries may carry anything else (bitmap, box…)
 */

/**
 * @param {{ windowMs?: number, perTrack?: number, maxTotal?: number }} [options]
 *   windowMs: frames older than this are let go; perTrack: the best this many are kept per person;
 *   maxTotal: never more than this many across everyone (the oldest go first)
 */
export function createBestFrames({ windowMs = 1000, perTrack = 3, maxTotal = 24 } = {}) {
  let byTrack = new Map(); // track id → entries, sharpest first

  const total = () => [...byTrack.values()].reduce((n, list) => n + list.length, 0);

  /** Lets go of entries older than the window; returns them. */
  function expire(now) {
    const gone = [];
    const next = new Map();
    for (const [id, list] of byTrack) {
      const keep = list.filter((e) => now - e.at <= windowMs);
      gone.push(...list.filter((e) => now - e.at > windowMs));
      if (keep.length) next.set(id, keep);
    }
    byTrack = next;
    return gone;
  }

  /** While over maxTotal, the oldest entry of all goes. */
  function trim() {
    const gone = [];
    while (total() > maxTotal) {
      let oldest = null;
      for (const [id, list] of byTrack) for (const e of list) if (!oldest || e.at < oldest.e.at) oldest = { id, e };
      const rest = byTrack.get(oldest.id).filter((e) => e !== oldest.e);
      byTrack = new Map(byTrack);
      if (rest.length) byTrack.set(oldest.id, rest); else byTrack.delete(oldest.id);
      gone.push(oldest.e);
    }
    return gone;
  }

  /**
   * Offers a scored frame of a person.
   * @returns {{ kept: boolean, evicted: object[] }} evicted: entries let go (the offered one too when
   *   not kept), for the caller to free
   */
  function offer(trackId, entry, now = entry.at) {
    const evicted = expire(now);
    const list = byTrack.get(trackId) ?? [];
    const worst = list[list.length - 1];
    if (list.length >= perTrack && entry.sharpness <= worst.sharpness) return { kept: false, evicted: [...evicted, entry] };
    const sorted = [...list, entry].sort((a, b) => b.sharpness - a.sharpness);
    byTrack = new Map(byTrack).set(trackId, sorted.slice(0, perTrack));
    evicted.push(...sorted.slice(perTrack));
    evicted.push(...trim());
    return { kept: evicted.indexOf(entry) < 0, evicted };
  }

  /** Whether a frame this sharp would be kept now (cheap: no change). */
  function wouldKeep(trackId, sharpness, now) {
    const list = (byTrack.get(trackId) ?? []).filter((e) => now - e.at <= windowMs);
    return list.length < perTrack || sharpness > list[list.length - 1].sharpness;
  }

  /** The sharpest kept frame of a person not older than `maxAgeMs`, or null. Stays in the ring. */
  function best(trackId, now, maxAgeMs = windowMs) {
    return (byTrack.get(trackId) ?? []).find((e) => now - e.at <= maxAgeMs) ?? null;
  }

  /** Lets go of everyone not in `alive`; returns their entries. */
  function keepOnly(alive) {
    const gone = [];
    const next = new Map();
    for (const [id, list] of byTrack) {
      if (alive.has(id)) next.set(id, list); else gone.push(...list);
    }
    byTrack = next;
    return gone;
  }

  function clear() {
    const gone = [...byTrack.values()].flat();
    byTrack = new Map();
    return gone;
  }

  return Object.freeze({ offer, wouldKeep, best, keepOnly, expire, clear, size: total, tracks: () => byTrack.size });
}

const ANGLE_BONUS = 1.5; // a picture from a face angle not chosen yet counts this much more

/**
 * A few good pictures spread in time: the best first, then the next best at least `minGapMs` from
 * every one chosen, preferring a face angle not chosen yet. Returned in time order.
 * @param {Array<{ at: number, quality: number, angle?: string | null }>} candidates
 * @param {{ count?: number, minGapMs?: number }} [options]
 */
export function pickSpread(candidates, { count = 5, minGapMs = 1000 } = {}) {
  const chosen = [];
  const angles = new Set();
  let rest = [...candidates];
  while (chosen.length < count && rest.length) {
    rest = rest.filter((c) => chosen.every((p) => Math.abs(p.at - c.at) >= minGapMs));
    if (!rest.length) break;
    const worth = (c) => c.quality * (c.angle && !angles.has(c.angle) && chosen.length ? ANGLE_BONUS : 1);
    const next = rest.reduce((a, b) => (worth(b) > worth(a) ? b : a));
    chosen.push(next);
    if (next.angle) angles.add(next.angle);
    rest = rest.filter((c) => c !== next);
  }
  return chosen.sort((a, b) => a.at - b.at);
}

const SIDEWAYS = 0.2; // the nose this many eye distances off the middle: turned to one side

/**
 * Which way a face is turned, from its five landmarks (right eye, left eye, nose, mouth corners, in
 * any one unit): "front", "left" (the person's own left) or "right"; null without usable landmarks.
 */
export function yawClass(landmarks) {
  if (!Array.isArray(landmarks) || landmarks.length < 3) return null;
  const [a, b, nose] = landmarks;
  const eyes = Math.hypot(b[0] - a[0], b[1] - a[1]);
  if (!(eyes > 0)) return null;
  const offset = (nose[0] - (a[0] + b[0]) / 2) / eyes;
  if (offset >= SIDEWAYS) return 'left';
  if (offset <= -SIDEWAYS) return 'right';
  return 'front';
}
