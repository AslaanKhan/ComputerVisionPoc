// Scoring the lab's identification against hand-made marks, so every change is measured instead of
// judged by eye. For each saved frame: the marks (what is really there) and the lab's answers (each
// with a score). An answer is right when it names the same kind as a mark and their boxes overlap
// enough (intersection over union, IoU ≥ 0.5, the usual rule). Then:
// - found:    marks the lab got right;
// - missed:   marks it did not find;
// - invented: answers matching no mark (a chair where there is none);
// - wrong kind: answers on a marked thing but naming another kind (counted apart, also as invented).
// Only kinds the marker checked in that frame are scored, so unmarked kinds are not held against it.
// Boxes are { x, y, w, h } in 0..1 of the frame.

export const SAME_PLACE = 0.5;

export function iou(a, b) {
  const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
  if (w <= 0 || h <= 0) return 0;
  const shared = w * h;
  return shared / (a.w * a.h + b.w * b.h - shared);
}

const emptyCounts = () => ({ marks: 0, found: 0, missed: 0, invented: 0, wrongKind: 0 });

/**
 * One frame at one score cut-off.
 * @param {Array<{ label: string, x: number, y: number, w: number, h: number }>} marks
 * @param {Array<{ label: string, score: number, x: number, y: number, w: number, h: number }>} answers
 * @param {{ checked: string[], minScore: number }} options
 * @returns {Record<string, ReturnType<typeof emptyCounts>>} counts per kind
 */
export function scoreFrame(marks, answers, { checked, minScore }) {
  const kinds = new Set(checked);
  const counts = {};
  const count = (kind) => (counts[kind] ??= emptyCounts());
  const truth = marks.filter((m) => kinds.has(m.label));
  const taken = new Set();
  for (const m of truth) count(m.label).marks += 1;
  const ranked = answers.filter((a) => kinds.has(a.label) && a.score >= minScore).sort((a, b) => b.score - a.score);
  for (const a of ranked) {
    let best = -1;
    let bestOverlap = SAME_PLACE;
    truth.forEach((m, i) => {
      if (taken.has(i) || m.label !== a.label) return;
      const o = iou(m, a);
      if (o >= bestOverlap) { best = i; bestOverlap = o; }
    });
    if (best >= 0) { taken.add(best); count(a.label).found += 1; continue; }
    count(a.label).invented += 1;
    if (truth.some((m) => m.label !== a.label && iou(m, a) >= SAME_PLACE)) count(a.label).wrongKind += 1;
  }
  truth.forEach((m, i) => { if (!taken.has(i)) count(m.label).missed += 1; });
  return counts;
}

/** Adds per-kind counts together. */
export function addCounts(...all) {
  const total = {};
  for (const counts of all) {
    for (const [kind, c] of Object.entries(counts)) {
      const t = (total[kind] ??= emptyCounts());
      for (const key of Object.keys(t)) t[key] += c[key];
    }
  }
  return total;
}

/** Overall and per-kind rates: precision (answers that were right) and recall (marks found). */
export function summarise(counts) {
  const all = Object.values(counts).reduce((t, c) => {
    for (const key of Object.keys(t)) t[key] += c[key];
    return t;
  }, emptyCounts());
  const rates = (c) => ({
    ...c,
    precision: c.found + c.invented ? c.found / (c.found + c.invented) : null,
    recall: c.marks ? c.found / c.marks : null,
  });
  return { overall: rates(all), kinds: Object.fromEntries(Object.entries(counts).map(([k, c]) => [k, rates(c)])) };
}

/**
 * The whole test set at each score cut-off, to choose one.
 * @param {Array<{ marks: object[], answers: object[], checked: string[] }>} frames
 * @param {number[]} cutoffs
 */
export function sweep(frames, cutoffs) {
  return cutoffs.map((minScore) => ({
    minScore,
    ...summarise(addCounts(...frames.map((f) => scoreFrame(f.marks, f.answers, { checked: f.checked, minScore })))),
  }));
}
