// Bookmarks on recordings: the error the web layer answers with and the query rules. The saved
// bookmarks live in the bookmark repository (src/repos/bookmarks.json.js), handed out here under
// the name callers have always used.
import { parseClock } from '../recordings/clock.js';
import { MAX_LIST } from './validate.js';

export { createBookmarksJson as createBookmarkStore } from '../repos/bookmarks.json.js';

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

const endSecs = (b) => parseClock(b.end ?? b.start);

/** Keeps the bookmarks that match the query, newest moment first. */
export function selectBookmarks(all, { nvrId = null, cameraNo = null, from = null, to = null } = {}, limit = MAX_LIST) {
  return all
    .filter((b) => (nvrId === null || b.nvrId === nvrId) && (cameraNo === null || b.cameraNo === cameraNo))
    .filter((b) => (from === null || endSecs(b) >= from) && (to === null || parseClock(b.start) <= to))
    .sort((a, b) => parseClock(b.start) - parseClock(a.start) || b.createdAt.localeCompare(a.createdAt))
    .slice(0, limit);
}

