// Saving a list that the server keeps as a whole (saved views, wall tours) with its version: each
// answer carries the list's version, and a save names the version it was based on (If-Match). When
// someone else saved first the server answers 409 STALE; the latest list is then read again, so the
// page shows it, and the error goes back to the caller to say this change wasn't saved.
import { request } from './api.js';

/**
 * @param {{ path: string, key: 'views'|'tours' }} opts  path: e.g. 'api/views'; key: the list's name in the answer
 * @returns {{ read: () => Promise<{ items: unknown[]|null }>, save: (items: unknown[]) => Promise<{ items: unknown[]|null }> }}
 *   items: the server's list (null when the answer has none)
 */
export function createListSaver({ path, key }) {
  /** The version of the list as last read or saved; null until the server gives one. */
  let version = null;
  const take = (data) => {
    version = Number.isInteger(data?.version) ? data.version : null;
    return { items: Array.isArray(data?.[key]) ? data[key] : null };
  };
  const read = async () => take(await request('GET', path));

  return Object.freeze({
    read,
    async save(items) {
      const headers = version === null ? {} : { 'If-Match': `"${version}"` };
      try {
        return take(await request('PUT', path, { [key]: items }, { headers }));
      } catch (err) {
        if (err?.code === 'STALE') err.latest = await read().catch(() => null);
        throw err;
      }
    },
  });
}
