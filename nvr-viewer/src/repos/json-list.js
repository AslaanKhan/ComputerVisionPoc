// A list kept in one JSON file and replaced as a whole (saved views, wall tours).
import { createWriteQueue, loadJsonList, writeJsonAtomic } from './json-file.js';

/**
 * @template T
 * @typedef {{ list: () => readonly T[], replace: (items: readonly T[]) => Promise<readonly T[]> }} ListRepository
 */

/**
 * @template T
 * @param {{ filePath: string, key: string, label: string, logger: { warn: (msg: string) => void },
 *   parse: (items: unknown) => ({ ok: true, value: readonly T[] } | { ok: false, reason: string }),
 *   stamp: (next: readonly T[], previous: readonly T[], nowIso: string) => readonly T[], now: () => string }} opts
 *   key: the file's property holding the list ({ "views": [...] }); stamp sets each item's updatedAt
 * @returns {Promise<ListRepository<T>>}
 */
export async function createJsonList({ filePath, key, label, logger, parse, stamp, now }) {
  let items = await loadJsonList(filePath, { label, logger, parse: (data) => parse(data?.[key]) });
  const queue = createWriteQueue();

  const write = async (next) => {
    const stamped = stamp(next, items, now());
    await writeJsonAtomic(filePath, { [key]: stamped });
    items = stamped;
    return stamped;
  };

  return Object.freeze({
    list: () => items,
    replace: (next) => queue(() => write(next)),
  });
}
