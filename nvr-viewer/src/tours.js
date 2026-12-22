// Wall tours: the live wall moves through saved views and recorders' cameras on a timer.
// Stored as JSON next to the saved views; replaced as a whole like them.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { logger as defaultLogger } from './logger.js';

export const MAX_TOURS = 20;
export const MAX_TOUR_STEPS = 30;
/** Shortest and longest time one page of a tour stays on screen. */
export const MIN_TOUR_SECS = 5;
export const MAX_TOUR_SECS = 600;
/** The built-in "All cameras" view, which a tour may show like a saved one. */
export const ALL_VIEW_ID = 'all';

const ID_RE = /^[a-z0-9-]{1,40}$/;
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const UNSAFE_NAME_RE = /[\x00-\x1f\x7f<>]/;

/**
 * @typedef {{ kind: 'view', id: string } | { kind: 'recorder', id: string }} TourStep
 *   view: a saved view's id, or "all" for every camera; recorder: every camera of one recorder.
 * @typedef {{ id: string, name: string, secs: number, skipOffline: boolean, steps: TourStep[], updatedAt?: string }} Tour
 *   secs: how long each page stays on screen. skipOffline: cameras without a picture are left out.
 */

const stepSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('view'), id: z.string().regex(ID_RE, 'must be a saved view id') }),
  z.strictObject({ kind: z.literal('recorder'), id: z.string().regex(NVR_ID_RE, 'must be a recorder id (8 characters, 0-9 and a-f)') }),
], { message: 'must be a view or a recorder' });

const tourSchema = z.strictObject({
  id: z.string().regex(ID_RE, 'use 1-40 lower-case letters, digits or dashes'),
  name: z.string().trim().min(1, 'give the tour a name').max(40, 'up to 40 characters')
    .refine((n) => !UNSAFE_NAME_RE.test(n), 'no angle brackets or control characters'),
  secs: z.number({ message: 'must be a number of seconds' }).int('must be a whole number of seconds')
    .min(MIN_TOUR_SECS, `must be ${MIN_TOUR_SECS} seconds or more`).max(MAX_TOUR_SECS, `must be ${MAX_TOUR_SECS} seconds or less`),
  skipOffline: z.boolean().default(true),
  steps: z.array(stepSchema).min(1, 'add at least one view or recorder').max(MAX_TOUR_STEPS, `at most ${MAX_TOUR_STEPS} steps`),
  // Accepted so a client can send back what it read; the server always sets it itself.
  updatedAt: z.string().max(40).optional(),
});

const listSchema = z.array(tourSchema).max(MAX_TOURS, `at most ${MAX_TOURS} tours`)
  .refine((tours) => new Set(tours.map((t) => t.id)).size === tours.length, 'each tour needs its own id');

const bodySchema = z.strictObject({ tours: listSchema });

const freezeTour = (t) => Object.freeze({ ...t, steps: Object.freeze(t.steps.map((s) => Object.freeze({ kind: s.kind, id: s.id }))) });
const issuesOf = (error) => error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`);

/**
 * Validates an untrusted `PUT /api/tours` body (its shape; what the steps point at is checked by the route).
 * @param {unknown} input
 * @returns {{ ok: true, value: readonly Tour[] } | { ok: false, errors: string[] }}
 */
export function validateTours(input) {
  const result = bodySchema.safeParse(input ?? {});
  if (!result.success) return { ok: false, errors: issuesOf(result.error) };
  return { ok: true, value: Object.freeze(result.data.tours.map(freezeTour)) };
}

/** Whether two tours show the same thing (the time they were saved aside). */
export const sameTour = (a, b) => Boolean(a && b) && a.name === b.name && a.secs === b.secs
  && a.skipOffline === b.skipOffline && JSON.stringify(a.steps) === JSON.stringify(b.steps);

/**
 * Steps of new or changed tours that point at a view or recorder that does not exist. Tours saved
 * earlier are left alone: a view deleted since then is skipped when the tour plays.
 * @param {readonly Tour[]} next @param {readonly Tour[]} previous
 * @param {{ hasView: (id: string) => boolean, hasRecorder: (id: string) => boolean }} known
 * @returns {string[]} problems, in plain words
 */
export function missingTargets(next, previous, { hasView, hasRecorder }) {
  const before = new Map(previous.map((t) => [t.id, t]));
  return next.flatMap((tour, i) => {
    if (sameTour(before.get(tour.id), tour)) return [];
    return tour.steps.flatMap((step, j) => {
      if (step.kind === 'view' && step.id !== ALL_VIEW_ID && !hasView(step.id)) return [`tours.${i}.steps.${j}: that saved view does not exist any more`];
      if (step.kind === 'recorder' && !hasRecorder(step.id)) return [`tours.${i}.steps.${j}: that recorder is not in this app any more`];
      return [];
    });
  });
}

/**
 * Sets `updatedAt`: kept for tours that did not change, `nowIso` for new or changed ones.
 * @param {readonly Tour[]} next @param {readonly Tour[]} previous @param {string} nowIso @returns {readonly Tour[]}
 */
export function stampTours(next, previous, nowIso) {
  const before = new Map(previous.map((t) => [t.id, t]));
  return Object.freeze(next.map((tour) => {
    const old = before.get(tour.id);
    const updatedAt = old?.updatedAt && sameTour(old, tour) ? old.updatedAt : nowIso;
    const { id, name, secs, skipOffline, steps } = tour;
    return freezeTour({ id, name, secs, skipOffline, steps, updatedAt });
  }));
}

/** Reads the tours file. Missing gives []; damaged is kept aside as *.bad and gives []. */
async function loadTours(filePath, logger) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`Wall tours: cannot read ${filePath} (${err.message}); starting with none.`);
    return Object.freeze([]);
  }
  let reason;
  try {
    const parsed = listSchema.safeParse(JSON.parse(raw)?.tours);
    if (parsed.success) return Object.freeze(parsed.data.map(freezeTour));
    reason = issuesOf(parsed.error).slice(0, 3).join('; ');
  } catch (err) {
    reason = err.message;
  }
  const backup = `${filePath}.bad`;
  await fs.copyFile(filePath, backup).catch(() => undefined);
  logger.warn(`Wall tours: ${filePath} is damaged (${reason}); starting with none. The old file was kept as ${backup}.`);
  return Object.freeze([]);
}

/**
 * File-backed list of tours, replaced as a whole. Writes are atomic (temp file + rename) and
 * queued so overlapping saves never interleave.
 * @param {string} filePath
 * @param {{ logger?: typeof defaultLogger, now?: () => string }} [opts]
 * @returns {Promise<{ list: () => readonly Tour[], replace: (tours: readonly Tour[]) => Promise<readonly Tour[]> }>}
 */
export async function createTourStore(filePath, { logger = defaultLogger, now = () => new Date().toISOString() } = {}) {
  let tours = await loadTours(filePath, logger);
  let writes = Promise.resolve();

  const write = async (next) => {
    const stamped = stampTours(next, tours, now());
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ tours: stamped }, null, 2), { mode: 0o600 });
    await fs.rename(tmp, filePath);
    tours = stamped;
    return stamped;
  };

  return Object.freeze({
    list: () => tours,
    replace(next) {
      const run = writes.then(() => write(next), () => write(next));
      writes = run.catch(() => undefined);
      return run;
    },
  });
}
