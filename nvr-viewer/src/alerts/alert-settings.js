// Per-recorder Live alerts settings, kept in <data>/live-alerts.json (mode 600): on/off, the
// chosen kinds, and the backup of the recorder's triggers taken before they were changed (the
// whole GET /ISAPI/Event/triggers answer and each changed trigger's own document).
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const OFF = Object.freeze({ enabled: false, types: Object.freeze([]), changed: Object.freeze([]), backup: null });

/** @param {string} file */
export async function createAlertSettings(file) {
  let all = {};
  try {
    all = JSON.parse(await fs.readFile(file, 'utf8')) ?? {};
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  let writing = Promise.resolve();
  const persist = () => {
    const snapshot = JSON.stringify(all);
    writing = writing.then(async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
      await fs.writeFile(tmp, snapshot, { mode: 0o600 });
      await fs.rename(tmp, file);
    });
    return writing;
  };
  return Object.freeze({
    /** @param {string} nvrId */
    get: (nvrId) => ({ ...OFF, ...(all[nvrId] ?? {}) }),
    /** Replaces one recorder's entry. */
    set: async (nvrId, value) => { all = { ...all, [nvrId]: value }; await persist(); },
    remove: async (nvrId) => { const { [nvrId]: _gone, ...rest } = all; all = rest; await persist(); },
    /** Recorders with alerts on: id -> chosen kinds. */
    enabled: () => new Map(Object.entries(all).filter(([, v]) => v?.enabled).map(([id, v]) => [id, new Set(v.types)])),
  });
}
