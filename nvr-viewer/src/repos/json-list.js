// A list kept in one JSON file and replaced as a whole (saved views, wall tours). The file also holds
// the list's version (list-version.js): { "<key>": [...], "version": n }. A file written before
// versions existed reads as version 1.
import { createWriteQueue, loadJsonList, writeJsonAtomic } from './json-file.js';
import { checkListVersion, versionOr1 } from './list-version.js';

/**
 * @template T
 * @typedef {{ list: () => readonly T[], version: () => number,
 *   replace: (items: readonly T[], opts?: { ifMatch?: number|null }) => Promise<readonly T[]>,
 *   forScope: (scope?: unknown) => ListRepository<T> }} ListRepository
 *   replace with ifMatch: refused with StaleListError when the list's version is not ifMatch.
 *   forScope: the Postgres repositories' request-bound view; here there is one list, so it is this one.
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
  let version = versionOr1(undefined);
  let items = await loadJsonList(filePath, {
    label, logger,
    parse: (data) => {
      const parsed = parse(data?.[key]);
      if (parsed.ok) version = versionOr1(data?.version);
      return parsed;
    },
  });
  const queue = createWriteQueue();

  const write = async (next, ifMatch) => {
    checkListVersion(ifMatch, version);
    const stamped = stamp(next, items, now());
    await writeJsonAtomic(filePath, { [key]: stamped, version: version + 1 });
    items = stamped;
    version += 1;
    return stamped;
  };

  const repo = Object.freeze({
    list: () => items,
    version: () => version,
    replace: (next, { ifMatch } = {}) => queue(() => write(next, ifMatch)),
    forScope: () => repo,
  });
  return repo;
}
