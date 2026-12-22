// Plain-language log lines for recorders that stop or start answering. Only changes are
// logged (never every poll), so the log tells the story of an outage in two lines.
import { logger as defaultLogger } from './logger.js';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Short human duration: "35 s", "4 min", "9 h 12 min", "2 d 3 h".
 * @param {number} ms @returns {string}
 */
export function formatDuration(ms) {
  const safe = Math.max(0, Number(ms) || 0);
  if (safe < MINUTE) return `${Math.round(safe / SECOND)} s`;
  if (safe < HOUR) return `${Math.floor(safe / MINUTE)} min`;
  if (safe < DAY) {
    const minutes = Math.floor((safe % HOUR) / MINUTE);
    return `${Math.floor(safe / HOUR)} h${minutes ? ` ${minutes} min` : ''}`;
  }
  const hours = Math.floor((safe % DAY) / HOUR);
  return `${Math.floor(safe / DAY)} d${hours ? ` ${hours} h` : ''}`;
}

/** @param {{ name?: string, host?: string, id?: string }} nvr @returns {string} */
const label = (nvr) => `Recorder "${nvr.name || nvr.host || nvr.id}"`;

/**
 * Remembers whether each recorder answered at its last check and logs only the changes.
 * A recorder seen for the first time is logged only if it is not answering.
 * @param {{ logger?: typeof defaultLogger, now?: () => number }} [opts]
 */
export function createReachabilityLog({ logger = defaultLogger, now = Date.now } = {}) {
  /** @type {Map<string, { up: boolean, since: number }>} */
  let states = new Map();

  const setState = (id, up) => {
    states = new Map(states).set(id, Object.freeze({ up, since: now() }));
  };

  return Object.freeze({
    /**
     * Records one check result.
     * @param {{ id: string, name?: string, host?: string }} nvr
     * @param {boolean} answering  false only when the recorder could not be reached at all
     */
    record(nvr, answering) {
      const previous = states.get(nvr.id);
      if (previous && previous.up === answering) return;
      if (!answering) {
        logger.warn(`${label(nvr)} ${previous ? 'stopped answering' : 'is not answering'}.`);
      } else if (previous) {
        logger.info(`${label(nvr)} is answering again (was down ${formatDuration(now() - previous.since)}).`);
      }
      setState(nvr.id, answering);
    },

    /** What the last check of a recorder found, or null before any. @param {string} id */
    state: (id) => states.get(id) ?? null,

    /** Forgets a removed recorder. @param {string} id */
    forget(id) {
      if (!states.has(id)) return;
      const next = new Map(states);
      next.delete(id);
      states = next;
    },
  });
}

/**
 * Logs a recorder at another site connecting in, and its disconnect with how long it was up.
 * @param {{ on: (event: 'close', fn: () => void) => void }} session
 * @param {{ name?: string, host?: string, id?: string }} nvr
 * @param {string} fromAddress  the recorder's public IP
 * @param {{ logger?: typeof defaultLogger, now?: () => number }} [opts]
 */
export function logRemoteSession(session, nvr, fromAddress, { logger = defaultLogger, now = Date.now } = {}) {
  const connectedAt = now();
  logger.info(`${label(nvr)} connected from ${fromAddress}.`);
  session.on('close', () => {
    logger.warn(`${label(nvr)} disconnected (was connected ${formatDuration(now() - connectedAt)}).`);
  });
}
