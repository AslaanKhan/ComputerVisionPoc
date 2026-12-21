// How good the lab's picks are, measured against every frame it could have picked. In the
// "keep every frame" test the lab saves each person's crop on every analysed frame with its
// sharpness, and marks the frames it actually used (for a face read, a look, a picture). For each
// pick: its rank among that person's frames by sharpness, and the share of frames it was sharper
// than. Per kind of pick and per test session: the average of those, and the share of picks in the
// sharpest tenth. Also the disk estimate and the time cap of a test session.

export const TOP_SHARE = 0.1;

/**
 * Where one picked frame stands among all frames of its person.
 * @param {number[]} sharpnessList every frame's sharpness (the picked one included)
 * @param {number} picked the picked frame's sharpness
 * @returns {{ rank: number, of: number, sharperThan: number, top: boolean }} rank 1 = sharpest;
 *   sharperThan: the share of the other frames that are less sharp (1 when it is the only frame)
 */
export function pickStanding(sharpnessList, picked) {
  const of = sharpnessList.length;
  const sharper = sharpnessList.filter((s) => s > picked).length;
  const less = sharpnessList.filter((s) => s < picked).length;
  const others = Math.max(0, of - 1);
  return { rank: sharper + 1, of, sharperThan: others ? less / others : 1, top: sharper < Math.max(1, Math.ceil(of * TOP_SHARE)) };
}

const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

/**
 * The summary of picks, by kind.
 * @param {Array<{ frames: Array<{ seq: number, sharpness: number }>, picks: Array<{ seq: number, kind: string }> }>} tracks
 * @returns {Record<string, { picks: number, avgRank: number, avgSharperThan: number, topShare: number }>}
 *   picks whose frame was not saved (dropped) are left out
 */
export function pickSummary(tracks) {
  const byKind = new Map();
  for (const t of tracks) {
    const bySeq = new Map(t.frames.map((f) => [f.seq, f.sharpness]));
    const all = t.frames.map((f) => f.sharpness);
    for (const p of t.picks) {
      if (!bySeq.has(p.seq)) continue;
      const s = pickStanding(all, bySeq.get(p.seq));
      byKind.set(p.kind, [...(byKind.get(p.kind) ?? []), s]);
    }
  }
  return Object.fromEntries([...byKind].map(([kind, list]) => [kind, {
    picks: list.length,
    avgRank: mean(list.map((s) => s.rank)),
    avgSharperThan: mean(list.map((s) => s.sharperThan)),
    topShare: list.filter((s) => s.top).length / list.length,
  }]));
}

/**
 * The picture the lab chose before sharpest-frame picking: among the frames a look used ("look"
 * picks), the one with the best height × √sharpness (the old picture score); null without looks.
 * @param {Array<{ seq: number, sharpness: number, box: { h: number } }>} frames
 * @param {Array<{ seq: number, kind: string }>} picks
 * @returns {{ seq: number, kind: 'picture-old' } | null}
 */
export function oldPicturePick(frames, picks) {
  const looked = new Set(picks.filter((p) => p.kind === 'look').map((p) => p.seq));
  const quality = (f) => f.box.h * Math.sqrt(Math.max(0, f.sharpness));
  const best = frames.filter((f) => looked.has(f.seq)).reduce((a, b) => (!a || quality(b) > quality(a) ? b : a), null);
  return best ? { seq: best.seq, kind: 'picture-old' } : null;
}

/**
 * About how much disk a test session uses a minute.
 * @param {{ fps: number, people: number, kbPerCrop: number }} rate
 */
export const bytesPerMinute = ({ fps, people, kbPerCrop }) => Math.round(fps * 60 * people * kbPerCrop * 1024);

/**
 * The time cap and counters of one test session (auto-stop after `maxMs`).
 * @param {{ startedAt: number, maxMs: number }} options
 */
export function createSessionCap({ startedAt, maxMs }) {
  let counts = { saved: 0, dropped: 0, bytes: 0 };
  let stoppedWhy = null;
  return Object.freeze({
    /** Whether crops may still be added at `now` (stops itself once the time is up). */
    open(now) {
      if (!stoppedWhy && now - startedAt >= maxMs) stoppedWhy = 'time';
      return !stoppedWhy;
    },
    saved(bytes) { counts = { ...counts, saved: counts.saved + 1, bytes: counts.bytes + bytes }; },
    dropped(n = 1) { counts = { ...counts, dropped: counts.dropped + n }; },
    stop(why = 'asked') { stoppedWhy ??= why; },
    status(now) {
      const minutes = Math.max(1 / 60, (Math.min(now, startedAt + maxMs) - startedAt) / 60000);
      return { ...counts, stopped: stoppedWhy, leftMs: Math.max(0, startedAt + maxMs - now), bytesPerMinute: Math.round(counts.bytes / minutes) };
    },
  });
}
