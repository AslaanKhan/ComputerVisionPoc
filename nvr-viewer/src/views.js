// Saved camera views ("walls"): named layouts of tiles, each tile pointing at one camera
// of one recorder. Stored as JSON next to the recorder list. The built-in "All cameras"
// view is computed in the browser and is never stored here.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { logger as defaultLogger } from './logger.js';
import { MAX_SHAPE_TILES, sanitizeShape, shapeCount } from '../public/js/shapes.js';

export const VIEW_LAYOUTS = Object.freeze([1, 4, 9, 16]);
export const MAX_VIEWS = 30;
const MAX_CAMERA_NO = 256;
/** Most cameras one view holds; it is shown one grid at a time, on pages. */
export const MAX_VIEW_TILES = 256;
const ID_RE = /^[a-z0-9-]{1,40}$/;
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const UNSAFE_NAME_RE = /[\x00-\x1f\x7f<>]/;

/**
 * @typedef {{ nvrId: string, cameraNo: number } | null} ViewTile
 * @typedef {import('../public/js/shapes.js').LayoutChoice} LayoutChoice
 * @typedef {{ id: string, name: string, layout: number, shape?: LayoutChoice, focus?: boolean, tiles: ViewTile[],
 *   updatedAt?: string }} View
 *   layout: tiles per page. shape: where each tile sits (a preset id such as "1+3", or a drawn layout).
 *   Views without a shape are a square grid of 1, 4, 9 or 16; focus (older views) is "1 big + 3".
 *   tiles: the view's cameras in order; at least one grid, more are shown on pages.
 */

const tileSchema = z.strictObject({
  nvrId: z.string().regex(NVR_ID_RE, 'must be a recorder id (8 characters, 0-9 and a-f)'),
  cameraNo: z.number({ message: 'must be a camera number' }).int('must be a whole number')
    .min(1, 'must be 1 or more').max(MAX_CAMERA_NO, `must be ${MAX_CAMERA_NO} or less`),
}).nullable();

// A preset id or a drawn layout; checked (inside the grid, no overlaps) and made canonical by sanitizeShape.
const shapeSchema = z.unknown().transform((raw, ctx) => {
  const shape = sanitizeShape(raw);
  if (shape === null) {
    ctx.addIssue({ code: 'custom', message: `must be a layout: whole units inside the grid, no tiles overlapping, 1-${MAX_SHAPE_TILES} tiles` });
    return z.NEVER;
  }
  return typeof shape === 'string' ? shape : { cols: shape.cols, rows: shape.rows, cells: shape.cells.map((c) => ({ ...c })) };
});

const viewSchema = z.strictObject({
  id: z.string().regex(ID_RE, 'use 1-40 lower-case letters, digits or dashes'),
  name: z.string().trim().min(1, 'give the view a name').max(40, 'up to 40 characters')
    .refine((n) => !UNSAFE_NAME_RE.test(n), 'no angle brackets or control characters'),
  layout: z.number().int('must be a whole number').min(1, 'must be 1 or more')
    .max(MAX_SHAPE_TILES, `must be ${MAX_SHAPE_TILES} or less`),
  shape: shapeSchema.optional(),
  tiles: z.array(tileSchema).max(MAX_VIEW_TILES, `at most ${MAX_VIEW_TILES} cameras in one view`),
  focus: z.boolean().optional(),
  // Accepted so a client can send back what it read; the server always sets it itself.
  updatedAt: z.string().max(40).optional(),
}).refine((v) => v.shape !== undefined || VIEW_LAYOUTS.includes(v.layout), {
  path: ['layout'], message: `must be one of ${VIEW_LAYOUTS.join(', ')}`,
}).refine((v) => v.shape === undefined || shapeCount(v.shape) === v.layout, {
  path: ['shape'], message: 'must have as many tiles as the layout',
}).refine((v) => v.tiles.length >= v.layout, {
  path: ['tiles'], message: 'needs at least one entry per tile in the layout',
}).refine((v) => !v.focus || v.layout === 4, {
  path: ['focus'], message: 'the one-big-camera layout needs 4 tiles',
});

const listSchema = z.array(viewSchema).max(MAX_VIEWS, `at most ${MAX_VIEWS} saved views`)
  .refine((views) => new Set(views.map((v) => v.id)).size === views.length, 'each view needs its own id');

const bodySchema = z.strictObject({ views: listSchema });

const freezeShape = (shape) => (typeof shape === 'object'
  ? Object.freeze({ ...shape, cells: Object.freeze(shape.cells.map((c) => Object.freeze({ ...c }))) })
  : shape);

const freezeView = (v) => Object.freeze({
  ...v,
  ...(v.shape !== undefined ? { shape: freezeShape(v.shape) } : {}),
  tiles: Object.freeze(v.tiles.map((t) => (t ? Object.freeze({ ...t }) : null))),
});

const issuesOf = (error) => error.issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`);

/**
 * Validates an untrusted `PUT /api/views` body.
 * @param {unknown} input
 * @returns {{ ok: true, value: readonly View[] } | { ok: false, errors: string[] }}
 */
export function validateViews(input) {
  const result = bodySchema.safeParse(input ?? {});
  if (!result.success) return { ok: false, errors: issuesOf(result.error) };
  return { ok: true, value: Object.freeze(result.data.views.map(freezeView)) };
}

const sameContent = (a, b) => a.name === b.name && a.layout === b.layout && Boolean(a.focus) === Boolean(b.focus)
  && JSON.stringify(a.shape ?? null) === JSON.stringify(b.shape ?? null) && JSON.stringify(a.tiles) === JSON.stringify(b.tiles);

/**
 * Sets `updatedAt`: kept for views that did not change, `nowIso` for new or changed ones.
 * @param {readonly View[]} next @param {readonly View[]} previous @param {string} nowIso
 * @returns {readonly View[]}
 */
export function stampViews(next, previous, nowIso) {
  const before = new Map(previous.map((v) => [v.id, v]));
  return Object.freeze(next.map((view) => {
    const old = before.get(view.id);
    const updatedAt = old && old.updatedAt && sameContent(old, view) ? old.updatedAt : nowIso;
    const focus = view.focus ? { focus: true } : {};
    const shape = view.shape !== undefined ? { shape: view.shape } : {};
    return freezeView({ id: view.id, name: view.name, layout: view.layout, ...shape, ...focus, tiles: view.tiles, updatedAt });
  }));
}

/** Reads the views file. Missing gives []; unreadable is kept aside as *.bad and gives []. */
async function loadViews(filePath, logger) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return Object.freeze([]);
    logger.warn(`Saved views: cannot read ${filePath} (${err.message}); starting with none.`);
    return Object.freeze([]);
  }
  let reason;
  try {
    const parsed = listSchema.safeParse(JSON.parse(raw)?.views);
    if (parsed.success) return Object.freeze(parsed.data.map(freezeView));
    reason = issuesOf(parsed.error).slice(0, 3).join('; ');
  } catch (err) {
    reason = err.message;
  }
  const backup = `${filePath}.bad`;
  await fs.copyFile(filePath, backup).catch(() => undefined);
  logger.warn(`Saved views: ${filePath} is damaged (${reason}); starting with none. The old file was kept as ${backup}.`);
  return Object.freeze([]);
}

/**
 * File-backed list of saved views, replaced as a whole. Writes are atomic (temp file +
 * rename) and queued so overlapping saves never interleave.
 * @param {string} filePath
 * @param {{ logger?: typeof defaultLogger, now?: () => string }} [opts]
 * @returns {Promise<{ list: () => readonly View[], replace: (views: readonly View[]) => Promise<readonly View[]> }>}
 */
export async function createViewStore(filePath, { logger = defaultLogger, now = () => new Date().toISOString() } = {}) {
  let views = await loadViews(filePath, logger);
  let writes = Promise.resolve();

  const write = async (next) => {
    const stamped = stampViews(next, views, now());
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ views: stamped }, null, 2), { mode: 0o600 });
    await fs.rename(tmp, filePath);
    views = stamped;
    return stamped;
  };

  return Object.freeze({
    list: () => views,
    replace(next) {
      const run = writes.then(() => write(next), () => write(next));
      writes = run.catch(() => undefined);
      return run;
    },
  });
}
