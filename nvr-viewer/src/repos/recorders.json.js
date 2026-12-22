// Saved recorders in nvrs.json: the JSON recorder repository (user-management spec §5.2).
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createWriteQueue, writeJsonAtomic } from './json-file.js';
import { keptPin, keptWaiting, withAttempt } from './recorder-rules.js';

/** @typedef {import('./recorder-rules.js').NvrRecord} NvrRecord */

async function load(filePath) {
  try {
    const parsed = JSON.parse(await fs.readFile(filePath, 'utf8'));
    if (!Array.isArray(parsed?.nvrs)) throw new Error('missing "nvrs" array');
    return Object.freeze(parsed.nvrs.map((n) => Object.freeze({ ...n })));
  } catch (err) {
    if (err.code === 'ENOENT') return Object.freeze([]);
    throw new Error(`Cannot read saved recorders from ${filePath}: ${err.message}`);
  }
}

/**
 * File-backed list of saved recorders. Credentials are stored in plain JSON on this
 * machine only (file mode 600 where the OS supports it); the API never returns them.
 * @param {string} filePath
 * @returns {Promise<{ list: () => readonly NvrRecord[], get: (id: string) => NvrRecord | null,
 *   add: (value: import('../validation.js').NvrInput) => Promise<NvrRecord>,
 *   update: (id: string, value: import('../validation.js').NvrInput) => Promise<NvrRecord|null>,
 *   pinTls: (id: string, fingerprint: string) => Promise<NvrRecord|null>,
 *   noteWaitingCertificate: (id: string, seen: { fingerprint: string, ip: string, at: number }) => Promise<NvrRecord|null>,
 *   forgetCertificate: (id: string) => Promise<NvrRecord|null>,
 *   remove: (id: string) => Promise<boolean> }>}
 */
export async function createRecordersJson(filePath) {
  let nvrs = await load(filePath);
  const queue = createWriteQueue();

  /**
   * Runs `update` against the latest list inside the write queue, so overlapping
   * changes never overwrite each other. `update` returns null to skip writing.
   */
  const persist = (update) => queue(async () => {
    const next = update(nvrs);
    if (next === null) return false;
    await writeJsonAtomic(filePath, { nvrs: next });
    nvrs = next;
    return true;
  });

  return Object.freeze({
    list: () => nvrs,
    get: (id) => nvrs.find((n) => n.id === id) ?? null,
    async add(value) {
      const now = new Date().toISOString();
      const record = Object.freeze({ ...value, id: randomBytes(4).toString('hex'), createdAt: now, updatedAt: now });
      await persist((current) => Object.freeze([...current, record]));
      return record;
    },
    /**
     * Replaces a saved recorder's settings, keeping its id and createdAt.
     * @returns {Promise<NvrRecord|null>} the new record, or null for an unknown id
     */
    async update(id, value) {
      let updated = null;
      await persist((current) => {
        const old = current.find((n) => n.id === id);
        if (!old) return null;
        // updatedAt must change even within the same millisecond: it versions cached sessions.
        const stamp = new Date(Math.max(Date.now(), Date.parse(old.updatedAt) + 1 || 0)).toISOString();
        updated = Object.freeze({
          ...value, ...keptPin(old, value), ...keptWaiting(old, value), id, createdAt: old.createdAt, updatedAt: stamp,
        });
        return Object.freeze(current.map((n) => (n.id === id ? updated : n)));
      });
      return updated;
    },
    /**
     * Pins a recorder's TLS certificate fingerprint (CP Plus Auto Connect, approved by the admin)
     * and drops its waiting list. Not an edit: updatedAt stays, so cached sessions and running
     * streams are kept.
     * @param {string} id @param {string} fingerprint
     * @returns {Promise<NvrRecord|null>} the new record, or null for an unknown id
     */
    async pinTls(id, fingerprint) {
      let updated = null;
      await persist((current) => {
        const old = current.find((n) => n.id === id);
        if (!old) return null;
        const { tlsWaiting: _approvedOrDropped, ...rest } = old;
        updated = Object.freeze({ ...rest, tlsPin: fingerprint });
        return Object.freeze(current.map((n) => (n.id === id ? updated : n)));
      });
      return updated;
    },
    /**
     * Notes a certificate that signed in under a recorder with no approved certificate, for the
     * admin to approve. Not an edit (updatedAt stays). Only for a recorder with no pin.
     * @param {string} id @param {{ fingerprint: string, ip: string, at: number }} seen
     * @returns {Promise<NvrRecord|null>} the record (unchanged when nothing new), or null
     */
    async noteWaitingCertificate(id, seen) {
      let result = null;
      await persist((current) => {
        const old = current.find((n) => n.id === id);
        result = old ?? null;
        if (!old || old.tlsPin) return null;
        const tlsWaiting = withAttempt(old.tlsWaiting ?? [], seen);
        if (!tlsWaiting) return null;
        result = Object.freeze({ ...old, tlsWaiting });
        return Object.freeze(current.map((n) => (n.id === id ? result : n)));
      });
      return result;
    },
    /**
     * Forgets the approved certificate and the waiting list: the recorder's next sign-in waits
     * for approval again (a replaced or reset recorder). Not an edit (updatedAt stays).
     * @param {string} id
     * @returns {Promise<NvrRecord|null>}
     */
    async forgetCertificate(id) {
      let updated = null;
      await persist((current) => {
        const old = current.find((n) => n.id === id);
        if (!old) return null;
        const { tlsPin: _pin, tlsWaiting: _waiting, ...rest } = old;
        updated = Object.freeze({ ...rest, tlsPin: '' });
        return Object.freeze(current.map((n) => (n.id === id ? updated : n)));
      });
      return updated;
    },
    remove(id) {
      return persist((current) => (current.some((n) => n.id === id)
        ? Object.freeze(current.filter((n) => n.id !== id))
        : null));
    },
  });
}
