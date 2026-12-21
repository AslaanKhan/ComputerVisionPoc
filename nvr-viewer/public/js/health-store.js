// The latest health of every recorder, as checked by the main screen (one request at a time,
// recorders on the wall every 15 s, the rest every 30 s). Other parts of the page (for example
// the Status & help drawer) can read it instead of asking the recorders again.

/** @typedef {import('./health.js').Health} Health */

let healthById = new Map();
const listeners = new Set();

/** @param {string} id @returns {Health|null} the last known health, or null when never checked */
export function getHealth(id) {
  return healthById.get(id) ?? null;
}

/** @returns {Map<string, Health>} a copy of every recorder's last known health */
export function allHealth() {
  return new Map(healthById);
}

/** Calls `fn(id, health)` whenever a recorder's health changes. @returns {() => void} unsubscribe */
export function onHealthChange(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Records a recorder's health (main screen only). @param {string} id @param {Health} health */
export function publishHealth(id, health) {
  healthById = new Map(healthById).set(id, health);
  listeners.forEach((fn) => fn(id, health));
}

/** Forgets recorders that were removed (main screen only). @param {Set<string>} keep */
export function keepHealth(keep) {
  healthById = new Map([...healthById].filter(([id]) => keep.has(id)));
}
