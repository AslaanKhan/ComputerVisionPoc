// Bookmarks on recordings, kept in one JSON file in the app's data folder. Writes are atomic
// (temp file + rename) and queued, so overlapping changes never interleave. An unreadable file
// is kept aside as *.bad and the app starts with no bookmarks rather than not at all.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { parseClock } from '../recordings/clock.js';
import { MAX_BOOKMARKS, MAX_LIST, rangeIsValid, storedSchema } from './validate.js';

/**
 * @typedef {{ id: string, nvrId: string, cameraNo: number, start: string, end: string|null, note: string,
 *   createdAt: string, updatedAt: string }} Bookmark
 */

export class BookmarkError extends Error {
  /** @param {'NOT_FOUND'|'LIMIT'|'VALIDATION'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'BookmarkError';
    this.code = code;
  }
}

const fileSchema = z.object({ bookmarks: z.array(storedSchema).max(MAX_BOOKMARKS) });

async function load(filePath, logger) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`Bookmarks: cannot read ${filePath} (${err.message}); starting with none.`);
    return Object.freeze([]);
  }
  let reason;
  try {
    const parsed = fileSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return Object.freeze(parsed.data.bookmarks.map((b) => Object.freeze({ ...b })));
    reason = parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
  } catch (err) {
    reason = err.message;
  }
  const backup = `${filePath}.bad`;
  await fs.copyFile(filePath, backup).catch(() => undefined);
  logger.warn(`Bookmarks: ${filePath} is damaged (${reason}); starting with none. The old file was kept as ${backup}.`);
  return Object.freeze([]);
}

const endSecs = (b) => parseClock(b.end ?? b.start);

/** Keeps the bookmarks that match the query, newest moment first. */
export function selectBookmarks(all, { nvrId = null, cameraNo = null, from = null, to = null } = {}, limit = MAX_LIST) {
  return all
    .filter((b) => (nvrId === null || b.nvrId === nvrId) && (cameraNo === null || b.cameraNo === cameraNo))
    .filter((b) => (from === null || endSecs(b) >= from) && (to === null || parseClock(b.start) <= to))
    .sort((a, b) => parseClock(b.start) - parseClock(a.start) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

/**
 * @param {string} filePath
 * @param {{ logger?: { warn: Function }, now?: () => string, newId?: () => string }} [opts]
 */
export async function createBookmarkStore(filePath, {
  logger = { warn() {} }, now = () => new Date().toISOString(), newId = () => randomBytes(6).toString('hex'),
} = {}) {
  let bookmarks = await load(filePath, logger);
  let writes = Promise.resolve();

  async function persist(next) {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify({ bookmarks: next }, null, 2), { mode: 0o600 });
    await fs.rename(tmp, filePath);
    bookmarks = next;
  }

  /** Runs one change after the ones before it; a failed write leaves the list as it was. */
  function queued(change) {
    const run = writes.then(() => change(bookmarks));
    writes = run.catch(() => undefined);
    return run;
  }

  /** @param {{ nvrId: string, cameraNo: number, start: string, end: string|null, note: string }} input */
  const add = (input) => queued(async (current) => {
    if (current.length >= MAX_BOOKMARKS) throw new BookmarkError('LIMIT', `There are already ${MAX_BOOKMARKS} bookmarks. Delete some first.`);
    let id = newId();
    while (current.some((b) => b.id === id)) id = newId();
    const stamp = now();
    const bookmark = Object.freeze({ id, ...input, end: input.end ?? null, createdAt: stamp, updatedAt: stamp });
    await persist(Object.freeze([...current, bookmark]));
    return bookmark;
  });

  /** @param {string} id @param {{ start?: string, end?: string|null, note?: string }} patch */
  const update = (id, patch) => queued(async (current) => {
    const old = current.find((b) => b.id === id);
    if (!old) throw new BookmarkError('NOT_FOUND', 'That bookmark does not exist.');
    const changed = Object.freeze({ ...old, ...patch, updatedAt: now() });
    if (!rangeIsValid(changed)) throw new BookmarkError('VALIDATION', 'The end must be after the start, and at most a day later.');
    await persist(Object.freeze(current.map((b) => (b.id === id ? changed : b))));
    return changed;
  });

  /** @param {string} id @returns {Promise<boolean>} */
  const remove = (id) => queued(async (current) => {
    if (!current.some((b) => b.id === id)) return false;
    await persist(Object.freeze(current.filter((b) => b.id !== id)));
    return true;
  });

  return Object.freeze({
    /** @param {Parameters<typeof selectBookmarks>[1]} [query] @returns {readonly Bookmark[]} */
    list: (query) => selectBookmarks(bookmarks, query),
    get: (id) => bookmarks.find((b) => b.id === id) ?? null,
    count: () => bookmarks.length,
    add, update, remove,
  });
}
