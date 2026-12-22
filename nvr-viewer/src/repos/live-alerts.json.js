// Live alert settings: the JSON live-alert repository (user-management spec §5.2).
// Per-recorder Live alerts settings, kept in <data>/live-alerts.json (mode 600): on/off, the
// chosen kinds, and the backup of the recorder's triggers taken before they were changed (the
// whole GET /ISAPI/Event/triggers answer and each changed trigger's own document).
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const OFF = Object.freeze({ enabled: false, types: Object.freeze([]), changed: Object.freeze([]), backup: null });

/** @param {string} file */
export async function createLiveAlertsJson(file) {
  let all = {};
  try {
    all = JSON.parse(await fs.readFile(file, 'utf8')) ?? {};
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  // One write at a time, each working on the latest entries: memory changes only once the file
  // is written, and a failed write fails only its own save (the next one starts afresh).
  let writing = Promise.resolve();
  const persist = (update) => {
    const job = async () => {
      const next = update(all);
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
      try {
        await fs.writeFile(tmp, JSON.stringify(next), { mode: 0o600 });
        await fs.rename(tmp, file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
      all = next;
    };
    const run = writing.then(job, job);
    writing = run.catch(() => undefined);
    return run;
  };
  return Object.freeze({
    /** @param {string} nvrId */
    get: (nvrId) => ({ ...OFF, ...(all[nvrId] ?? {}) }),
    /** Replaces one recorder's entry. */
    set: (nvrId, value) => persist((current) => ({ ...current, [nvrId]: value })),
    remove: (nvrId) => persist(({ [nvrId]: _gone, ...rest }) => rest),
    /** Recorders with alerts on: id -> chosen kinds. */
    enabled: () => new Map(Object.entries(all).filter(([, v]) => v?.enabled).map(([id, v]) => [id, new Set(v.types)])),
  });
}
