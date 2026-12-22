// Bookmarks on recordings, kept in one JSON file in the app's data folder: the JSON bookmark
// repository (user-management spec §5.2). Writes are atomic (temp file + rename) and queued, so
// overlapping changes never interleave. An unreadable file is kept aside as *.bad and the app
// starts with no bookmarks rather than not at all.
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { BookmarkError, selectBookmarks } from '../bookmarks/store.js';
import { MAX_BOOKMARKS, rangeIsValid, storedSchema } from '../bookmarks/validate.js';
import { createWriteQueue, loadJsonList, writeJsonAtomic } from './json-file.js';

/** @typedef {import('../bookmarks/store.js').Bookmark} Bookmark */

const fileSchema = z.object({ bookmarks: z.array(storedSchema).max(MAX_BOOKMARKS) });

/** Checks the whole file. @returns {{ ok: true, value: readonly Bookmark[] } | { ok: false, reason: string }} */
function parseFile(data) {
  const parsed = fileSchema.safeParse(data);
  if (parsed.success) return { ok: true, value: Object.freeze(parsed.data.bookmarks.map((b) => Object.freeze({ ...b }))) };
  return { ok: false, reason: parsed.error.issues.slice(0, 3).map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') };
}

/**
 * @param {string} filePath
 * @param {{ logger?: { warn: Function }, now?: () => string, newId?: () => string }} [opts]
 */
export async function createBookmarksJson(filePath, {
  logger = { warn() {} }, now = () => new Date().toISOString(), newId = () => randomBytes(6).toString('hex'),
} = {}) {
  let bookmarks = await loadJsonList(filePath, { label: 'Bookmarks', logger, parse: parseFile });
  const queue = createWriteQueue();

  async function persist(next) {
    await writeJsonAtomic(filePath, { bookmarks: next });
    bookmarks = next;
  }

  /** Runs one change after the ones before it; a failed write leaves the list as it was. */
  const queued = (change) => queue(() => change(bookmarks));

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
    /** The JSON files have no user accounts, so no bookmark has a known author. */
    creatorOf: () => null,
    add, update, remove,
  });
}
