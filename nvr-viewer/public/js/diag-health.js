import { api } from './api.js';

/** A recorder is asked again only after this long, however often the drawer opens. */
export const RECHECK_MS = 60_000;

/**
 * Remembers each recorder's last health answer for this page session.
 * A recorder that rejected the password is never asked again here (until reload),
 * so opening the drawer can't add login attempts that would lock the account.
 * @type {Map<string, { status: string, at: number }>}
 */
let known = new Map();

const remember = (id, status) => { known = new Map(known).set(id, { status, at: Date.now() }); };

const isFresh = (entry) => entry && (entry.status === 'auth' || Date.now() - entry.at < RECHECK_MS);

/**
 * @param {string} id
 * @returns {Promise<string>} health status
 */
async function checkOne(id) {
  try {
    const health = await api.health(id);
    return health?.status || 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Lists recorders with their last known state, without asking any recorder.
 * @param {Array<{ id: string, name: string }>} nvrs
 * @returns {Array<{ id: string, name: string, status: string }>}
 */
export function knownStates(nvrs) {
  return nvrs.map((n) => ({ id: n.id, name: n.name, status: known.get(n.id)?.status ?? 'checking' }));
}

/**
 * Asks the recorders that need it, one at a time, and reports progress after each answer.
 * @param {Array<{ id: string, name: string }>} nvrs
 * @param {(states: Array<{ id: string, name: string, status: string }>) => void} onUpdate
 * @param {() => boolean} isCancelled stop early when the drawer closes
 * @returns {Promise<void>}
 */
export async function refreshStates(nvrs, onUpdate, isCancelled) {
  onUpdate(knownStates(nvrs));
  for (const nvr of nvrs) {
    if (isCancelled()) return;
    if (isFresh(known.get(nvr.id))) continue;
    remember(nvr.id, await checkOne(nvr.id));
    if (isCancelled()) return;
    onUpdate(knownStates(nvrs));
  }
}
