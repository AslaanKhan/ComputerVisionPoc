// Saved recorders in nvrs.json: the JSON recorder repository (user-management spec §5.2).
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createWriteQueue, writeJsonAtomic } from './json-file.js';
import { connectionOf, keptPin, keptWaiting, withAttempt } from './recorder-rules.js';
import { createWriteListeners } from './write-listeners.js';
import { NO_SEAL } from '../crypto/json-seal.js';

/** @typedef {import('./recorder-rules.js').NvrRecord} NvrRecord */

/** The record's secrets, encrypted in the file when the app has a key (crypto/json-seal.js). */
const SECRET_FIELDS = Object.freeze(['password', 'isupKey']);

/** A copy of the record with `change(value, place)` applied to each secret it holds. */
const withSecrets = (record, change) => ({
  ...record,
  ...Object.fromEntries(SECRET_FIELDS.filter((f) => typeof record[f] === 'string').map((f) => [f, change(record[f], `recorder:${record.id}:${f}`)])),
});

/** The record with its secrets opened. One that this PC's key no longer opens stays, without its password. */
function openedRecord(record, seal) {
  try {
    return Object.freeze(withSecrets(record, seal.open));
  } catch (err) {
    if (seal === NO_SEAL) throw err;
    return Object.freeze({ ...withSecrets(record, () => ''), needsPassword: true });
  }
}

async function load(filePath, seal) {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (!Array.isArray(parsed?.nvrs)) throw new Error('missing "nvrs" array');
    const nvrs = Object.freeze(parsed.nvrs.map((n) => openedRecord(n, seal)));
    const isLost = nvrs.some((n, i) => n.needsPassword && !parsed.nvrs[i].needsPassword);
    if (isLost) await fs.copyFile(filePath, `${filePath}.unreadable-${Date.now()}`);
    return nvrs;
  } catch (err) {
    if (err.code === 'ENOENT') return Object.freeze([]);
    throw new Error(`Cannot read saved recorders from ${filePath}: ${err.message}`);
  }
}

// Each change to one saved record: given the record as it is, the new one, or null to leave it.

/** A saved recorder's new settings, keeping its id, createdAt and certificate state. */
const edited = (value) => (old) => {
  // updatedAt must change even within the same millisecond: it versions cached sessions.
  const stamp = new Date(Math.max(Date.now(), Date.parse(old.updatedAt) + 1 || 0)).toISOString();
  return Object.freeze({
    ...value, ...keptPin(old, value), ...keptWaiting(old, value), id: old.id, createdAt: old.createdAt, updatedAt: stamp,
  });
};

/** The approved certificate pinned; the waiting list dropped. */
const pinned = (fingerprint) => (old) => {
  const { tlsWaiting: _approvedOrDropped, ...rest } = old;
  return Object.freeze({ ...rest, tlsPin: fingerprint });
};

/** A certificate added to the waiting list; null when the recorder has a pin or nothing is new. */
const waiting = (seen) => (old) => {
  if (old.tlsPin) return null;
  const tlsWaiting = withAttempt(old.tlsWaiting ?? [], seen);
  return tlsWaiting ? Object.freeze({ ...old, tlsWaiting }) : null;
};

/** No approved certificate and no waiting list. */
const certificateForgotten = (old) => {
  const { tlsPin: _pin, tlsWaiting: _waiting, ...rest } = old;
  return Object.freeze({ ...rest, tlsPin: '' });
};

/**
 * The list in memory and its file, changed only inside the write queue so overlapping changes
 * never overwrite each other.
 * @param {string} filePath @param {readonly NvrRecord[]} initial
 * @param {import('../crypto/json-seal.js').JsonSeal} seal
 */
function createSavedList(filePath, initial, seal) {
  let nvrs = initial;
  const queue = createWriteQueue();

  /** Runs `update` against the latest list and saves its answer; `update` returns null to skip writing. */
  const persist = (update) => queue(async () => {
    const next = update(nvrs);
    if (next === null) return false;
    await writeJsonAtomic(filePath, { nvrs: next.map((n) => withSecrets(n, seal.seal)) });
    nvrs = next;
    return true;
  });

  /**
   * Applies `change` to one record and saves the list (nothing is written when it answers null).
   * @returns {Promise<NvrRecord|null>} the record as it is now, or null for an unknown id
   */
  const changeOne = async (id, change) => {
    let result = null;
    await persist((current) => {
      const old = current.find((n) => n.id === id);
      result = old ?? null;
      const next = old ? change(old) : null;
      if (!next) return null;
      result = next;
      return Object.freeze(current.map((n) => (n.id === id ? next : n)));
    });
    return result;
  };

  return Object.freeze({ current: () => nvrs, persist, changeOne });
}

/**
 * File-backed list of saved recorders. Credentials are stored in plain JSON on this
 * machine only (file mode 600 where the OS supports it); the API never returns them. With a `seal`
 * (the desktop app) the file holds them encrypted; a record whose password no longer opens is marked
 * `needsPassword` until it is edited (nothing signs in with it), and the file from before is copied.
 * @param {string} filePath
 * @param {{ seal?: import('../crypto/json-seal.js').JsonSeal }} [opts]
 * @returns {Promise<{ list: () => readonly NvrRecord[], get: (id: string) => NvrRecord | null,
 *   add: (value: import('../validation.js').NvrInput) => Promise<NvrRecord>,
 *   update: (id: string, value: import('../validation.js').NvrInput) => Promise<NvrRecord|null>,
 *   pinTls: (id: string, fingerprint: string) => Promise<NvrRecord|null>,
 *   noteWaitingCertificate: (id: string, seen: { fingerprint: string, ip: string, at: number }) => Promise<NvrRecord|null>,
 *   forgetCertificate: (id: string) => Promise<NvrRecord|null>,
 *   remove: (id: string) => Promise<boolean>,
 *   byDevice: (connection: string, deviceId: string) => NvrRecord|null, getByPublicId: (id: string) => NvrRecord|null,
 *   allForKeySync: () => readonly NvrRecord[], allForScheduler: () => readonly NvrRecord[],
 *   forScope: (scope?: unknown) => any, onWrite: (listener: () => void) => () => void }>}
 *   byDevice, getByPublicId, allForKeySync and allForScheduler are the Postgres repository's system
 *   methods; forScope is its request-bound view. Here there is one org, so the scope is ignored.
 *   onWrite listeners are told after every add, edit and removal.
 */
export async function createRecordersJson(filePath, { seal = NO_SEAL } = {}) {
  const saved = createSavedList(filePath, await load(filePath, seal), seal);
  const { persist, changeOne } = saved;
  const ofConnection = (connection) => saved.current().filter((n) => connectionOf(n) === connection);
  const listeners = createWriteListeners();
  /** A write that then tells the listeners. */
  const told = (fn) => async (...args) => {
    const result = await fn(...args);
    listeners.tell();
    return result;
  };

  const repo = Object.freeze({
    list: () => saved.current(),
    get: (id) => saved.current().find((n) => n.id === id) ?? null,
    add: told(async (value) => {
      const now = new Date().toISOString();
      const record = Object.freeze({ ...value, id: randomBytes(4).toString('hex'), createdAt: now, updatedAt: now });
      await persist((current) => Object.freeze([...current, record]));
      return record;
    }),
    /** Replaces a saved recorder's settings, keeping its id and createdAt. */
    update: told((id, value) => changeOne(id, edited(value))),
    /**
     * Pins a recorder's TLS certificate fingerprint (CP Plus Auto Connect, approved by the admin)
     * and drops its waiting list. Not an edit: updatedAt stays, so cached sessions and running
     * streams are kept.
     */
    pinTls: (id, fingerprint) => changeOne(id, pinned(fingerprint)),
    /**
     * Notes a certificate that signed in under a recorder with no approved certificate, for the
     * admin to approve. Not an edit (updatedAt stays). Only for a recorder with no pin.
     * @returns the record (unchanged when nothing new), or null
     */
    noteWaitingCertificate: (id, seen) => changeOne(id, waiting(seen)),
    /**
     * Forgets the approved certificate and the waiting list: the recorder's next sign-in waits
     * for approval again (a replaced or reset recorder). Not an edit (updatedAt stays).
     */
    forgetCertificate: (id) => changeOne(id, certificateForgotten),
    remove: told((id) => persist((current) => (current.some((n) => n.id === id)
      ? Object.freeze(current.filter((n) => n.id !== id))
      : null))),
    /** The recorder that claimed a device ID over that connection (Auto Connect or ISUP), or null. */
    byDevice: (connection, deviceId) => ofConnection(connection).find((n) => n.registrationId === deviceId) ?? null,
    /** The ISUP recorders, with their keys (the gateway's key list). */
    allForKeySync: () => Object.freeze(ofConnection('isup')),
    /** Every recorder (the previews scheduler and the warm keeper). */
    allForScheduler: () => saved.current(),
    /** The recorder with this id (every recorder here is in the one org). */
    getByPublicId: (id) => saved.current().find((n) => n.id === id) ?? null,
    forScope: () => repo,
    onWrite: listeners.onWrite,
  });
  return repo;
}
