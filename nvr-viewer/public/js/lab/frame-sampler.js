// Every person on every frame: the sharpest-frame step. On each video frame, each followed person is
// cut from the full-size video twice (cheap ImageBitmaps): small (at most 160 px tall) for the frame
// worker to score for sharpness, and at full size, held until the score is back. The best few full
// crops of the last second are kept per person (best-frames.js); the rest are closed at once. Face
// reads and sighting pictures then use the person's sharpest recent frame, with the person's box as
// it was on that frame. In the "keep every frame" test the small crops are also saved (frame worker).
import { createBestFrames } from './best-frames.js';
import { headArea } from './faces.js';

const SMALL_HEIGHT = 160; // the scored (and in the test, saved) crop is at most this tall
const MIN_HEIGHT_PX = 24; // smaller people are not scored: too few pixels to judge
const MARGIN_X = 0.08; // of the person's width, on each side
const MARGIN_Y = 0.04; // of the person's height, above and below
const SCORED_PART = 0.45; // the head and shoulders: the person's box from its top down to this share
const MAX_PEOPLE = 6; // people scored per frame (the largest first)
const MAX_WAITING = 2; // frames per person waiting for their score; past this the person skips a frame
export const WINDOW_MS = 1000;

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * The part of the frame cut for a person (pixels): their box with a margin, and their head-and-
 * shoulders close-up (faces.js headArea), so a face read can be cut from it later.
 */
export function captureRegion(box, frameWidth, frameHeight) {
  const head = headArea(box, frameWidth, frameHeight);
  const x0 = Math.min((box.x - box.w * MARGIN_X) * frameWidth, head.x * frameWidth);
  const y0 = Math.min((box.y - box.h * MARGIN_Y) * frameHeight, head.y * frameHeight);
  const x1 = Math.max((box.x + box.w * (1 + MARGIN_X)) * frameWidth, (head.x + head.w) * frameWidth);
  const y1 = Math.max((box.y + box.h * (1 + MARGIN_Y)) * frameHeight, (head.y + head.h) * frameHeight);
  const sx = Math.round(clamp(x0, 0, frameWidth - 1));
  const sy = Math.round(clamp(y0, 0, frameHeight - 1));
  const sw = Math.round(clamp(x1, sx + 1, frameWidth)) - sx;
  const sh = Math.round(clamp(y1, sy + 1, frameHeight)) - sy;
  const scoredTo = clamp(((box.y + box.h * SCORED_PART) * frameHeight - sy) / sh, 0.1, 1);
  return { sx, sy, sw, sh, part: { top: 0, bottom: scoredTo } };
}

/**
 * @param {{ link: ReturnType<typeof import('./frame-link.js').createFrameLink>, keepEvery: () => object | null }} options
 *   keepEvery: the every-frame test's details to save with each crop ({ firstAt by track… }), or null when off
 */
export function createFrameSampler({ link, keepEvery }) {
  const ring = createBestFrames({ windowMs: WINDOW_MS, perTrack: 3, maxTotal: 24 });
  let waiting = new Map(); // track id → scores on their way
  let lastSeq = new Map(); // track id → the newest frame number captured
  let stopped = false;
  const stats = { scored: 0, skipped: 0, ms: 0, scoreMs: 0, held: 0 };

  const close = (entries) => entries.forEach((e) => e.bitmap?.close());
  const ms = (took) => { stats.ms = stats.ms ? stats.ms + (took - stats.ms) * 0.1 : took; };

  /**
   * Cuts and scores each person on this frame.
   * @param {HTMLVideoElement} video
   * @param {Array<{ id: number, x: number, y: number, w: number, h: number, firstWall?: number }>} people
   *   boxes as they are on this frame (0..1)
   * @param {{ now: number, seq: number, wall: number }} at
   */
  function capture(video, people, { now, seq, wall }) {
    if (stopped) return;
    const start = performance.now();
    const W = video.videoWidth;
    const H = video.videoHeight;
    const keep = keepEvery();
    close(ring.expire(now));
    const largest = [...people].sort((a, b) => b.w * b.h - a.w * a.h).slice(0, MAX_PEOPLE);
    for (const p of largest) {
      if (p.h * H < MIN_HEIGHT_PX) continue;
      if ((waiting.get(p.id) ?? 0) >= MAX_WAITING) { stats.skipped += 1; continue; }
      const r = captureRegion(p, W, H);
      const smallH = Math.min(SMALL_HEIGHT, r.sh);
      const smallW = Math.max(8, Math.round((r.sw * smallH) / r.sh));
      let full;
      let small;
      try {
        full = createImageBitmap(video, r.sx, r.sy, r.sw, r.sh);
        small = createImageBitmap(video, r.sx, r.sy, r.sw, r.sh, { resizeWidth: smallW, resizeHeight: smallH, resizeQuality: 'medium' });
      } catch {
        return; // the video cannot be read here (core.frame notices and stops)
      }
      lastSeq = new Map(lastSeq).set(p.id, seq);
      waiting = new Map(waiting).set(p.id, (waiting.get(p.id) ?? 0) + 1);
      const box = { x: p.x, y: p.y, w: p.w, h: p.h };
      const region = { x: r.sx / W, y: r.sy / H, w: r.sw / W, h: r.sh / H };
      const meta = keep ? { trackId: p.id, seq, at: Math.round(wall), box, firstAt: p.firstWall ? Math.round(p.firstWall) : null } : null;
      score(p.id, full, small, { seq, at: now, wall, box, region, heightPx: p.h * H, part: r.part, meta });
    }
    ms(performance.now() - start);
  }

  async function score(trackId, fullP, smallP, entry) {
    let full = null;
    try {
      const [f, s] = await Promise.all([fullP, smallP]);
      full = f;
      const { sharpness, ms: took } = await link.ask('score', { bitmap: s, part: entry.part, keep: entry.meta }, [s]);
      stats.scoreMs = stats.scoreMs ? stats.scoreMs + (took - stats.scoreMs) * 0.1 : took;
      stats.scored += 1;
      if (stopped) { full.close(); return; }
      const { evicted } = ring.offer(trackId, { ...entry, meta: undefined, trackId, sharpness, bitmap: full }, performance.now());
      close(evicted);
    } catch {
      full?.close();
      if (!full) fullP.then((b) => b.close(), () => {});
      smallP.then((b) => b.close(), () => {}); // already handed over when the ask was made (closing twice is harmless)
    } finally {
      const n = (waiting.get(trackId) ?? 1) - 1;
      waiting = new Map(waiting);
      if (n > 0) waiting.set(trackId, n); else waiting.delete(trackId);
      stats.held = ring.size();
    }
  }

  return Object.freeze({
    capture,
    /** The sharpest recent frame of a person (stays in the ring: copy from its bitmap, do not close it). */
    best: (trackId, now, maxAgeMs) => ring.best(trackId, now, maxAgeMs),
    /** The newest frame number captured of a person (what a look "now" sees). */
    lastSeq: (trackId) => lastSeq.get(trackId) ?? null,
    /** Lets go of people no longer followed. */
    keepOnly(alive) {
      close(ring.keepOnly(alive));
      lastSeq = new Map([...lastSeq].filter(([id]) => alive.has(id)));
    },
    stats: () => ({ ...stats, held: ring.size() }),
    stop() {
      stopped = true;
      close(ring.clear());
    },
  });
}
