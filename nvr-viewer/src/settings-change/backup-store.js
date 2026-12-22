// Where settings backups live: on this server only, under <data>/settings-backups/<recorder>/
// (file mode 600; the documents may hold the recorder's own e-mail or DDNS passwords, so they
// never leave the server: the API returns summaries only).
//   changes.json        the last MAX_CHANGES single changes, each with the document before it
//   snapshots/<id>.json whole-settings backups, the newest MAX_SNAPSHOTS kept
// Reads and writes of one recorder's files take turns (one queue per recorder): on Windows a file
// cannot be replaced (rename) while it is open for reading, and a status read racing the end of a
// change once turned a final status into "unknown".
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_CHANGES = 50;
const MAX_SNAPSHOTS = 20;
const ID_RE = /^[a-z0-9-]{6,40}$/;
const NVR_RE = /^[a-f0-9]{8}$/;

/** A new id that sorts by time: "<ms base36>-<random>". */
export const newId = (now = Date.now()) => `${now.toString(36)}-${randomBytes(4).toString('hex')}`;

async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(3).toString('hex')}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
  await fs.rename(tmp, file);
}

async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err?.code === 'ENOENT') return fallback;
    throw err;
  }
}

/**
 * @param {string} dir  e.g. <data>/settings-backups
 */
export function createBackupStore(dir) {
  const folder = (nvrId) => {
    if (!NVR_RE.test(nvrId)) throw new Error('Bad recorder id');
    return path.join(dir, nvrId);
  };
  // One write at a time per recorder, so two changes never lose each other's record.
  const queues = new Map();
  const serial = (nvrId, task) => {
    const next = (queues.get(nvrId) ?? Promise.resolve()).then(task, task);
    queues.set(nvrId, next.catch(() => undefined));
    return next;
  };

  return Object.freeze({
    /** @returns {Promise<object[]>} newest first */
    changes: (nvrId) => serial(nvrId, () => readJson(path.join(folder(nvrId), 'changes.json'), [])),
    /** Adds a change record (newest first) or replaces one with the same id where it is. */
    saveChange: (nvrId, record) => serial(nvrId, async () => {
      const file = path.join(folder(nvrId), 'changes.json');
      const list = await readJson(file, []);
      const at = list.findIndex((r) => r.id === record.id);
      const next = at >= 0 ? list.map((r, i) => (i === at ? record : r)) : [record, ...list];
      await writeJson(file, next.slice(0, MAX_CHANGES));
    }),
    /**
     * Reads a change record and, in the same turn of the write queue, replaces it with what
     * `next(record)` returns (null: leave it). So a decision made on a record read earlier can
     * never overwrite a newer status. @returns {Promise<object|null>} the record as it is now
     */
    updateChange: (nvrId, id, next) => serial(nvrId, async () => {
      if (!ID_RE.test(id)) return null;
      const file = path.join(folder(nvrId), 'changes.json');
      const list = await readJson(file, []);
      const at = list.findIndex((r) => r.id === id);
      if (at < 0) return null;
      const updated = next(list[at]);
      if (!updated) return list[at];
      await writeJson(file, list.map((r, i) => (i === at ? updated : r)));
      return updated;
    }),
    change: (nvrId, id) => serial(nvrId, async () => (ID_RE.test(id) ? (await readJson(path.join(folder(nvrId), 'changes.json'), [])).find((r) => r.id === id) ?? null : null)),
    saveSnapshot: (nvrId, snapshot) => serial(nvrId, async () => {
      const snaps = path.join(folder(nvrId), 'snapshots');
      await writeJson(path.join(snaps, `${snapshot.id}.json`), snapshot);
      const names = (await fs.readdir(snaps)).filter((n) => n.endsWith('.json')).sort().reverse();
      await Promise.all(names.slice(MAX_SNAPSHOTS).map((n) => fs.rm(path.join(snaps, n), { force: true })));
    }),
    snapshot: (nvrId, id) => serial(nvrId, async () => (ID_RE.test(id) ? readJson(path.join(folder(nvrId), 'snapshots', `${id}.json`), null) : null)),
    /** @returns {Promise<object[]>} newest first, without the documents */
    snapshots: (nvrId) => serial(nvrId, async () => {
      const snaps = path.join(folder(nvrId), 'snapshots');
      const names = await fs.readdir(snaps).catch(() => []);
      const all = await Promise.all(names.filter((n) => n.endsWith('.json')).sort().reverse()
        .map((n) => readJson(path.join(snaps, n), null)));
      return all.filter(Boolean).map(({ items, ...rest }) => ({ ...rest, parts: items.length }));
    }),
    /** Drops every backup of a removed recorder. */
    forget: (nvrId) => serial(nvrId, () => fs.rm(folder(nvrId), { recursive: true, force: true })),
  });
}
