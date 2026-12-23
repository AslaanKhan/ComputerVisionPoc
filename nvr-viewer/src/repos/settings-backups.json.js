// Settings backups on this server: the JSON settings-backup repository (user-management spec §5.2).
// Where they live: on this server only, under <data>/settings-backups/<recorder>/
// (file mode 600; the documents may hold the recorder's own e-mail or DDNS passwords, so they
// never leave the server: the API returns summaries only).
//   changes.json        the last MAX_CHANGES single changes, each with the document before it
//   snapshots/<id>.json whole-settings backups, the newest MAX_SNAPSHOTS kept
// Reads and writes of one recorder's files take turns (one queue per recorder): on Windows a file
// cannot be replaced (rename) while it is open for reading, and a status read racing the end of a
// change once turned a final status into "unknown".
import fs from 'node:fs/promises';
import path from 'node:path';
import { writeJsonAtomic } from './json-file.js';
import { NO_SEAL } from '../crypto/json-seal.js';
import { badNvrId, ID_RE, MAX_CHANGES, MAX_SNAPSHOTS, NVR_RE } from './settings-rules.js';

/**
 * Reads and writes one JSON file; with a key (the desktop app) the whole content is encrypted.
 * @param {import('../crypto/json-seal.js').JsonSeal} seal
 */
function createFiles(seal) {
  const placeOf = (file) => `backup:${path.basename(file)}`;
  /** A sealed file's content. One that this PC's key no longer opens is moved aside and counts as missing. */
  async function opened(file, sealed, fallback) {
    try {
      return JSON.parse(seal.open(sealed, placeOf(file)));
    } catch (err) {
      if (seal === NO_SEAL) throw err;
      await fs.rename(file, `${file}.unreadable-${Date.now()}`).catch(() => undefined);
      return fallback;
    }
  }
  return Object.freeze({
    async writeJson(file, value) {
      const text = JSON.stringify(value);
      const sealed = seal.seal(text, placeOf(file));
      await writeJsonAtomic(file, sealed === text ? value : { sealed }, { pretty: false, dirMode: 0o700 });
    },
    async readJson(file, fallback) {
      try {
        const value = JSON.parse(await fs.readFile(file, 'utf8'));
        return typeof value?.sealed === 'string' ? await opened(file, value.sealed, fallback) : value;
      } catch (err) {
        if (err?.code === 'ENOENT') return fallback;
        throw err;
      }
    },
  });
}

/**
 * One queue per key: tasks with the same key run one after another, others run side by side.
 * @returns {<T>(key: string, task: () => Promise<T>) => Promise<T>}
 */
function createKeyedQueue() {
  const queues = new Map();
  return (key, task) => {
    const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
    queues.set(key, next.catch(() => undefined));
    return next;
  };
}

/** The change list with `record` added (newest first) or put in place of one with its id. */
const withChange = (list, record) => {
  const at = list.findIndex((r) => r.id === record.id);
  const next = at >= 0 ? list.map((r, i) => (i === at ? record : r)) : [record, ...list];
  return next.slice(0, MAX_CHANGES);
};

/** Snapshot file names in a folder, newest first (ids sort by time). */
const snapshotNames = async (snaps) => (await fs.readdir(snaps)).filter((n) => n.endsWith('.json')).sort().reverse();

/** Removes all but the newest MAX_SNAPSHOTS snapshots. */
async function pruneSnapshots(snaps) {
  const names = await snapshotNames(snaps);
  await Promise.all(names.slice(MAX_SNAPSHOTS).map((n) => fs.rm(path.join(snaps, n), { force: true })));
}

/** Every snapshot's summary, newest first, without the documents. */
async function snapshotSummaries(snaps, readJson) {
  const names = await snapshotNames(snaps).catch(() => []);
  const all = await Promise.all(names.map((n) => readJson(path.join(snaps, n), null)));
  return all.filter(Boolean).map(({ items, ...rest }) => ({ ...rest, parts: items.length }));
}

/**
 * Reads a change record and, in the same turn, replaces it with what `next(record)` returns
 * (null: leave it). @returns {Promise<object|null>} the record as it is now
 */
async function updateChangeIn(file, id, next, { readJson, writeJson }) {
  const list = await readJson(file, []);
  const at = list.findIndex((r) => r.id === id);
  if (at < 0) return null;
  const updated = next(list[at]);
  if (!updated) return list[at];
  await writeJson(file, list.map((r, i) => (i === at ? updated : r)));
  return updated;
}

/**
 * @param {string} dir  e.g. <data>/settings-backups
 * @param {{ seal?: import('../crypto/json-seal.js').JsonSeal }} [opts]
 */
export function createSettingsBackupsJson(dir, { seal = NO_SEAL } = {}) {
  const files = createFiles(seal);
  const { readJson, writeJson } = files;
  const folder = (nvrId) => {
    if (!NVR_RE.test(nvrId)) badNvrId();
    return path.join(dir, nvrId);
  };
  const changesFile = (nvrId) => path.join(folder(nvrId), 'changes.json');
  const snapsDir = (nvrId) => path.join(folder(nvrId), 'snapshots');
  // One write at a time per recorder, so two changes never lose each other's record.
  const serial = createKeyedQueue();

  return Object.freeze({
    /** @returns {Promise<object[]>} newest first */
    changes: (nvrId) => serial(nvrId, () => readJson(changesFile(nvrId), [])),
    /** Adds a change record (newest first) or replaces one with the same id where it is. */
    saveChange: (nvrId, record) => serial(nvrId, async () => {
      const file = changesFile(nvrId);
      await writeJson(file, withChange(await readJson(file, []), record));
    }),
    /**
     * Reads a change record and, in the same turn of the write queue, replaces it with what
     * `next(record)` returns (null: leave it). So a decision made on a record read earlier can
     * never overwrite a newer status. @returns {Promise<object|null>} the record as it is now
     */
    updateChange: (nvrId, id, next) => serial(nvrId, async () => (ID_RE.test(id) ? updateChangeIn(changesFile(nvrId), id, next, files) : null)),
    change: (nvrId, id) => serial(nvrId, async () => (ID_RE.test(id) ? (await readJson(changesFile(nvrId), [])).find((r) => r.id === id) ?? null : null)),
    saveSnapshot: (nvrId, snapshot) => serial(nvrId, async () => {
      await writeJson(path.join(snapsDir(nvrId), `${snapshot.id}.json`), snapshot);
      await pruneSnapshots(snapsDir(nvrId));
    }),
    snapshot: (nvrId, id) => serial(nvrId, async () => (ID_RE.test(id) ? readJson(path.join(snapsDir(nvrId), `${id}.json`), null) : null)),
    /** @returns {Promise<object[]>} newest first, without the documents */
    snapshots: (nvrId) => serial(nvrId, () => snapshotSummaries(snapsDir(nvrId), readJson)),
    /** Drops every backup of a removed recorder. */
    forget: (nvrId) => serial(nvrId, () => fs.rm(folder(nvrId), { recursive: true, force: true })),
  });
}
