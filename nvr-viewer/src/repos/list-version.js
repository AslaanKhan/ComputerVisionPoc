// Optimistic concurrency for the lists saved as a whole (saved views, wall tours; spec §3.11, §9.3).
// Each list has a version that starts at 1 and moves on with every save. A save may say which version
// it was based on (the HTTP If-Match); when the list has moved on since, the save is refused as STALE
// and nothing changes, so one person's save never silently drops another's.

/** The version of a list that was never saved. */
export const FIRST_LIST_VERSION = 1;

/** A save based on a list that has changed since it was read. */
export class StaleListError extends Error {
  /** @param {number} current the list's version now */
  constructor(current) {
    super('Someone else changed this list since it was loaded.');
    this.name = 'StaleListError';
    this.code = 'STALE';
    this.current = current;
  }
}

/**
 * Throws StaleListError when the save names a version that is not the current one.
 * @param {number|undefined|null} ifMatch the version the save was based on; none: no check
 * @param {number} current
 */
export function checkListVersion(ifMatch, current) {
  if (ifMatch !== undefined && ifMatch !== null && ifMatch !== current) throw new StaleListError(current);
}

/** A stored version, or the first one when it is missing or not a whole number above zero. @param {unknown} v */
export const versionOr1 = (v) => (Number.isSafeInteger(v) && v >= FIRST_LIST_VERSION ? v : FIRST_LIST_VERSION);
