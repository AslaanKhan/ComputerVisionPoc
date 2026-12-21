// Recorders log an event twice: when it starts and when it ends ("motionStart"/"motionStop",
// "Event Action:Event Start"/"Event End"). The page shows one line per event with how long it
// lasted, so a start and the next matching end are joined.

/**
 * @typedef {{ time: number, end: number|null, category: string, label: string, cameraNo: number|null,
 *   detail: string, source: string, phase?: 'start'|'end'|null, key?: string }} EventEntry
 *   time/end: clock seconds (recordings/clock.js); key: what a start and its end share
 */

/** Removes the pairing helpers from an entry. @param {EventEntry} entry */
const finished = ({ phase, key, ...rest }) => Object.freeze(rest);

/**
 * Joins each start with the next end of the same key. Ends without a start (the start was before
 * the searched span) and starts without an end (still going, or after it) stay single lines.
 * @param {EventEntry[]} entries  in time order
 * @returns {EventEntry[]} in time order
 */
export function joinStartEnd(entries) {
  const out = [];
  const open = new Map(); // key -> index in out
  for (const entry of entries) {
    const key = entry.key ?? null;
    if (entry.phase === 'start' && key) {
      open.set(key, out.length);
      out.push(entry);
    } else if (entry.phase === 'end' && key && open.has(key)) {
      const index = open.get(key);
      open.delete(key);
      out[index] = { ...out[index], end: entry.time };
    } else {
      out.push(entry);
    }
  }
  return out.map(finished);
}
