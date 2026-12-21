// The face book: faces read live, grouped by person ("Face A", "Face B"…), each group optionally
// named. Built to rather miss a match than merge two people:
// - faces seen in the same frame are different people: one frame never puts two faces in one group;
// - a face is compared with each group's kept samples (the mean of its best few matches, so one odd
//   sample cannot pull a stranger in), and joins only with a clear margin over the next-best group;
// - small or blurry faces need a higher similarity to join, and never become a group's samples;
// - only a strong match becomes a sample, so a group cannot drift from one person to the next
//   through a chain of borderline matches;
// - a face that is unclear (near a group but not near enough) starts a new group only when clean;
// - a face may be told which groups it cannot be (people standing elsewhere in the picture).
// Plain arithmetic, no browser needed. Group ids are local numbers; `dbId` ties a group to the
// findings database when there is one.
import { cosine } from './faces.js';

// OpenCV's SFace threshold (0.363) is for upright passport-like faces. On these cameras, which look
// down at people who look down, measured on Service area and Outside Sales Cabin: the same person's
// faces scored 0.35–0.89 against each other, different people 0.05–0.43, and at 0.363 two women
// (and, by a chain of borderline matches, two men) were merged into one group. Hence:
export const JOIN_AT = 0.45; // a face joins a group from this score (mean of its best matches)
const POOR_EXTRA = 0.1; // small or blurry faces must be this much more alike to join
const KEEP_AT = 0.5; // a face becomes one of the group's samples only from this score
const MARGIN = 0.06; // a join needs this much over the next-best group
const UNCLEAR_BELOW = 0.15; // within this of JOIN_AT a face is unclear rather than new
const TOP_SAMPLES = 3; // a group's score: the mean of its best this-many sample matches
const MAX_KEPT = 12; // samples kept per group (the newest)
// A face clear enough to start a group, and (stricter) clean enough to start one while unclear.
const START = { px: 40, score: 0.85, sharpness: 40 };
const CLEAN = { px: 64, score: 0.85, sharpness: 50 };
// Below any of these a face is poor: a higher bar to join, never a sample. The detector's own score
// matters: the back of a head beside the camera's clock (0.79) and an ear (0.81) scored 0.46–0.54
// against a real face.
const GOOD = { px: 48, score: 0.85, sharpness: 30 };

const passes = (f, bar) => f.sizePx >= bar.px && (bar.score === undefined || f.score >= bar.score) && f.sharpness >= bar.sharpness;
export const isPoor = (f) => !passes(f, GOOD);

const letter = (i) => (i < 26 ? String.fromCharCode(65 + i) : `${String.fromCharCode(65 + Math.floor(i / 26) - 1)}${String.fromCharCode(65 + (i % 26))}`);
const letterIndex = (label) => {
  const m = /^Face ([A-Z]{1,2})$/.exec(label ?? '');
  if (!m) return -1;
  const s = m[1];
  return s.length === 1 ? s.charCodeAt(0) - 65 : (s.charCodeAt(0) - 64) * 26 + (s.charCodeAt(1) - 65);
};

export const ACTIVE_MS = 10000; // a group matched this recently is left as it is by a refresh

const savedGroup = (s, id, { now, toLocal }) => ({
  id, dbId: s.id, label: s.label, name: s.name ?? '',
  kept: s.embeddings.slice(-MAX_KEPT).map((e) => Float32Array.from(e)),
  seen: s.samples ?? s.embeddings.length, seenHere: 0, firstAt: now, lastAt: s.lastSeenAt ? toLocal(s.lastSeenAt) : now, largestPx: 0,
});

/**
 * The face book's groups brought in line with the findings database (pure): groups made on other
 * pages are added, names and labels updated, groups deleted there dropped, and each group's samples
 * re-read (so pictures moved, removed or merged by hand count). A group matched in the last
 * ACTIVE_MS is not disturbed: it keeps its samples, and is kept even when the database does not list
 * it (it may have been saved after the list was read); its name and label still update. Groups never
 * saved (no database id yet) are kept as they are.
 * @param {ReadonlyArray<object>} groups the book's groups
 * @param {ReadonlyArray<{ id: string, label: string, name?: string | null, embeddings?: number[][], samples?: number, lastSeenAt?: number }>} saved
 * @param {{ now: number, toLocal?: (wall: number) => number, nextId: number, activeMs?: number }} options
 * @returns {{ groups: object[], nextId: number, removed: number[], added: number[] }}
 */
export function mergeSaved(groups, saved, { now, toLocal = () => now, nextId, activeMs = ACTIVE_MS }) {
  const byDb = new Map(saved.filter((s) => s.embeddings?.length).map((s) => [s.id, s]));
  const removed = [];
  const kept = groups.flatMap((g) => {
    if (g.dbId === null) return [g];
    const s = byDb.get(g.dbId);
    const active = now - g.lastAt < activeMs;
    if (!s) {
      if (active) return [g];
      removed.push(g.id);
      return [];
    }
    const named = { ...g, label: s.label, name: s.name ?? '' };
    return [active ? named : { ...named, kept: savedGroup(s, g.id, { now, toLocal }).kept, seen: Math.max(g.seen, s.samples ?? 0) }];
  });
  const known = new Set(groups.map((g) => g.dbId));
  let id = nextId;
  const fresh = [...byDb.values()].filter((s) => !known.has(s.id)).map((s) => savedGroup(s, id++, { now, toLocal }));
  return { groups: [...kept, ...fresh], nextId: id, removed, added: fresh.map((g) => g.id) };
}

/** How like a group a face is: the mean of its TOP_SAMPLES best matches among the group's samples. */
export function groupScore(kept, embedding) {
  const sims = kept.map((k) => cosine(k, embedding)).sort((a, b) => b - a).slice(0, TOP_SAMPLES);
  return sims.reduce((t, s) => t + s, 0) / sims.length;
}

/**
 * @param {{ sameAt?: number }} [options]
 */
export function createFaceBook({ sameAt = JOIN_AT } = {}) {
  let groups = [];
  let nextLetter = 0;
  let nextId = 1;

  /** Each face's scores against every group it may be, best first. */
  function rank(face) {
    return groups
      .filter((g) => !face.forbid?.has(g.id))
      .map((g) => ({ id: g.id, s: groupScore(g.kept, face.embedding) }))
      .sort((a, b) => b.s - a.s);
  }

  /** What a face would do on its own: join a group, start one, or neither (and why). */
  function decide(face) {
    const ranked = rank(face);
    const [best, second] = ranked;
    const joinAt = sameAt + (isPoor(face) ? POOR_EXTRA : 0);
    if (best && best.s >= joinAt) {
      if (second && best.s - second.s < MARGIN) return { join: null, why: 'between', best: best.s };
      return { join: best.id, s: best.s };
    }
    const unclear = best && best.s >= sameAt - UNCLEAR_BELOW;
    if (passes(face, unclear ? CLEAN : START)) return { start: true, best: best?.s ?? 0 };
    return { join: null, why: unclear ? 'unclear' : 'poor', best: best?.s ?? 0 };
  }

  function startGroup(face, now) {
    const g = {
      id: nextId++, dbId: null, label: `Face ${letter(nextLetter++)}`, name: '', kept: [face.embedding],
      seen: 1, seenHere: 1, firstAt: now, lastAt: now, largestPx: face.sizePx,
    };
    groups = [...groups, g];
    return { id: g.id, similarity: 1, isNew: true };
  }

  function joinGroup(id, face, s, now) {
    groups = groups.map((g) => (g.id !== id ? g : {
      ...g,
      kept: isPoor(face) || s < KEEP_AT ? g.kept : [...g.kept, face.embedding].slice(-MAX_KEPT),
      seen: g.seen + 1, seenHere: g.seenHere + 1, lastAt: now, largestPx: Math.max(g.largestPx, face.sizePx),
    }));
    return { id, similarity: s, isNew: false };
  }

  /**
   * The faces read in one frame (one look). Different faces of one frame never share a group: when
   * two want the same group, the closer one joins and the other is left unread.
   * @param {Array<{ embedding: Float32Array, sizePx: number, score: number, sharpness: number,
   *   forbid?: ReadonlySet<number> }>} faces
   * @param {number} now
   * @returns {Array<{ id: number, similarity: number, isNew: boolean } | { id: null, why: string, best: number }>}
   */
  function addFrame(faces, now) {
    const plans = faces.map((f, i) => ({ i, ...decide(f) }));
    const results = new Array(faces.length);
    const taken = new Set();
    for (const p of plans.filter((x) => x.join).sort((a, b) => b.s - a.s)) {
      if (taken.has(p.join)) { results[p.i] = { id: null, why: 'taken', best: p.s }; continue; }
      taken.add(p.join);
      results[p.i] = joinGroup(p.join, faces[p.i], p.s, now);
    }
    for (const p of plans) {
      if (results[p.i]) continue;
      results[p.i] = p.start ? startGroup(faces[p.i], now) : { id: null, why: p.why, best: p.best };
    }
    return results;
  }

  /** One face on its own. @returns the group joined or started, or null */
  function add(embedding, { now, sizePx, score = 1, sharpness = 100, forbid }) {
    const [r] = addFrame([{ embedding, sizePx, score, sharpness, forbid }], now);
    return r.id === null ? null : r;
  }

  /**
   * Groups from the findings database (names and samples), replacing what was there.
   * @param {Array<{ id: string, label: string, name?: string | null, embeddings: number[][], lastSeenAt?: number }>} saved
   * @param {number} now this page's clock; `toLocal` turns a saved wall-clock time into it
   */
  function load(saved, { now = 0, toLocal = () => now } = {}) {
    groups = saved.filter((s) => s.embeddings?.length).map((s) => savedGroup(s, nextId++, { now, toLocal }));
    nextLetter = Math.max(nextLetter, ...groups.map((g) => letterIndex(g.label) + 1));
  }

  /**
   * Brings the book in line with the findings database again (see mergeSaved).
   * @returns {{ removed: number[], added: number[] }} local ids dropped and added
   */
  function refresh(saved, { now = 0, toLocal = () => now, activeMs } = {}) {
    const out = mergeSaved(groups, saved, { now, toLocal, nextId, activeMs });
    groups = out.groups;
    nextId = out.nextId;
    nextLetter = Math.max(nextLetter, ...groups.map((g) => letterIndex(g.label) + 1));
    return { removed: out.removed, added: out.added };
  }

  /** Ties a group to its findings-database id (and the label the database gave it). */
  function bind(id, dbId, label) {
    groups = groups.map((g) => (g.id === id ? { ...g, dbId, label: label || g.label } : g));
  }

  function rename(id, name) {
    groups = groups.map((g) => (g.id === id ? { ...g, name: String(name).trim().slice(0, 40) } : g));
  }

  const find = (id) => groups.find((g) => g.id === id);
  const nameOf = (id) => { const g = find(id); return g ? g.name || g.label : ''; };

  return Object.freeze({
    add,
    addFrame,
    load,
    refresh,
    bind,
    rename,
    nameOf,
    dbIdOf: (id) => find(id)?.dbId ?? null,
    idOfDb: (dbId) => groups.find((g) => g.dbId === dbId)?.id ?? null,
    /** Groups without their samples. */
    groups: () => groups.map(({ kept, ...g }) => g),
    /** Groups with their samples, for measuring (groupReport). */
    samples: () => groups.map((g) => ({ id: g.id, label: g.label, kept: g.kept })),
    reset: () => { groups = []; nextLetter = 0; },
  });
}

/**
 * How tight each group is and how close it is to its nearest other group: the numbers that show
 * whether two people were merged (low within, or within no higher than nearest).
 * @param {Array<{ id: number | string, label: string, kept: ArrayLike<number>[] }>} groups
 */
export function groupReport(groups) {
  const pairs = (a, b, same) => {
    const out = [];
    a.forEach((x, i) => b.forEach((y, j) => { if (!same || j > i) out.push(cosine(x, y)); }));
    return out;
  };
  const stats = (v) => (v.length
    ? { mean: v.reduce((t, x) => t + x, 0) / v.length, min: Math.min(...v), max: Math.max(...v) }
    : null);
  return groups.map((g) => {
    const others = groups.filter((o) => o !== g).map((o) => ({ label: o.label, s: stats(pairs(g.kept, o.kept, false)) }));
    const nearest = others.reduce((best, o) => (!best || o.s.max > best.s.max ? o : best), null);
    return { id: g.id, label: g.label, samples: g.kept.length, within: stats(pairs(g.kept, g.kept, true)), nearest };
  });
}
