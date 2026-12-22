// Time arithmetic for the replay page, kept free of the page so it can be tested: which recording
// holds a moment (and where in it), what part of the day the timeline shows, and which findings
// are near the playing time.

export const DAY_MS = 24 * 60 * 60 * 1000;
export const NEAR_MS = 5 * 60 * 1000;

/** The end of a recording; one still being written ends now. */
export const endOf = (rec, now) => rec.endedAt ?? now;

/**
 * Wall-clock milliseconds per millisecond of video in a recording: above 1 when the link from the
 * recorder was slower than the video (see recordings-db.js). 1 while the file is still being written.
 */
export function wallRate(rec) {
  if (!rec.mediaMs || !rec.endedAt || rec.endedAt <= rec.startedAt) return 1;
  return (rec.endedAt - rec.startedAt) / rec.mediaMs;
}

/** The wall-clock time of second `seconds` of a recording. */
export const timeAt = (rec, seconds) => rec.startedAt + seconds * 1000 * wallRate(rec);

/**
 * The recording playing at `t` and the second within it; when `t` falls in a gap, the next
 * recording from its start (`gap: true`). Null when nothing is at or after `t`.
 * @param {{ startedAt: number, endedAt: number|null }[]} recs sorted by start
 */
export function findMoment(recs, t, now = Date.now()) {
  const hit = recs.findLast((r) => r.startedAt <= t && t < endOf(r, now));
  if (hit) return { rec: hit, offset: (t - hit.startedAt) / 1000 / wallRate(hit), gap: false };
  const next = recs.find((r) => r.startedAt > t);
  return next ? { rec: next, offset: 0, gap: true } : null;
}

/** The recording after `rec`, or null. */
export const nextRecording = (recs, rec) => recs.find((r) => r.startedAt > rec.startedAt) ?? null;

/** Local midnight of a "YYYY-MM-DD" day, in ms. */
export function dayStart(day) {
  const [y, m, d] = String(day).split('-').map(Number);
  return new Date(y, m - 1, d).getTime();
}

/** "YYYY-MM-DD" of a time, in local time. */
export function dayOf(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The [from, to) shown by the timeline: `minutes` long, centred on `center`, kept inside the day. */
export function viewRange(start, minutes, center) {
  const span = Math.min(minutes * 60_000, DAY_MS);
  if (span >= DAY_MS || center === null || center === undefined) return { from: start, to: start + span };
  const from = Math.min(Math.max(center - span / 2, start), start + DAY_MS - span);
  return { from, to: from + span };
}

/**
 * Where a zoomed timeline centres when nothing is playing: so that it starts at the day's first recorded
 * moment (before, it showed the first hours after midnight, usually with no video). Null without recordings.
 * @param {{ startedAt: number, endedAt: number|null }[]} recs
 * @param {number} start local midnight of the day
 * @param {number} minutes the timeline's span
 */
export function restingCenter(recs, start, minutes, now = Date.now()) {
  const span = Math.min(minutes * 60_000, DAY_MS);
  const inDay = recs.filter((r) => endOf(r, now) > start && r.startedAt < start + DAY_MS);
  if (!inDay.length) return null;
  const first = Math.max(start, Math.min(...inDay.map((r) => r.startedAt)));
  return first + span / 2;
}

/** A time as a percentage across the view, or null when outside it. */
export function percentOf(t, { from, to }) {
  if (t < from || t > to) return null;
  return ((t - from) / (to - from)) * 100;
}

/** Findings within NEAR_MS of `t`, oldest first. */
export function nearby(items, t, windowMs = NEAR_MS) {
  return items.filter((i) => Math.abs(markTime(i) - t) <= windowMs).sort((a, b) => markTime(a) - markTime(b));
}

/** Where a finding sits on the timeline: when a face was seen, or when a moving thing first appeared. */
export const markTime = (item) => (item.kind === 'sighting' ? item.firstAt : item.at);
