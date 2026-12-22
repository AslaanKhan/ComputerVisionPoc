// Shared plumbing of the JSON repositories: an atomic file write and a write queue.
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** Rename errors Windows gives while another process (a virus scanner, an indexer) holds the file. */
const RETRY_CODES = Object.freeze(new Set(['EPERM', 'EBUSY', 'EACCES']));
const RENAME_TRIES = 5;
const RENAME_BACKOFF_MS = 20;

/** Renames, trying again with a growing pause while the target is briefly locked. */
async function renameWithRetry(fsImpl, from, to, sleep) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await fsImpl.rename(from, to);
    } catch (err) {
      if (!RETRY_CODES.has(err?.code) || attempt >= RENAME_TRIES) throw err;
      await sleep(RENAME_BACKOFF_MS * 2 ** (attempt - 1));
    }
  }
}

/** Temp files writeJsonAtomic makes beside `<name>`: `<name>.<pid>.<hex>.tmp`. */
export const TEMP_FILE_RE = /\.\d+\.[a-f0-9]{12}\.tmp$/;

/**
 * Writes `data` as JSON: a new temp file beside the target (created, never reused, mode 600), then a
 * rename, so a crash never leaves half a file. The temp file is removed when anything fails.
 * @param {string} filePath
 * @param {unknown} data
 * @param {{ pretty?: boolean, dirMode?: number, fsImpl?: typeof fs, sleep?: (ms: number) => Promise<unknown> }} [opts]
 *   pretty: indented (the default) or compact; dirMode: the mode of folders it creates; fsImpl, sleep: for tests
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, data, { pretty = true, dirMode, fsImpl = fs, sleep = delay } = {}) {
  await fsImpl.mkdir(path.dirname(filePath), { recursive: true, ...(dirMode === undefined ? {} : { mode: dirMode }) });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await fsImpl.writeFile(tmp, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), { mode: 0o600, flag: 'wx' });
    await renameWithRetry(fsImpl, tmp, filePath, sleep);
  } catch (err) {
    await fsImpl.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Runs writes one after another, so overlapping saves never interleave. A failed write does not
 * stop the ones queued after it; its caller still sees the failure.
 * @returns {<T>(task: () => Promise<T>) => Promise<T>}
 */
export function createWriteQueue() {
  let last = Promise.resolve();
  return (task) => {
    const run = last.then(task, task);
    last = run.catch(() => undefined);
    return run;
  };
}

/**
 * Reads a JSON file holding one list. Missing gives []; unreadable gives [] with a warning; damaged
 * (not JSON, or `parse` says no) is kept aside as *.bad and gives [] with a warning.
 * @template T
 * @param {string} filePath
 * @param {{ label: string, logger: { warn: (msg: string) => void },
 *   parse: (data: unknown) => ({ ok: true, value: readonly T[] } | { ok: false, reason: string }) }} opts
 *   label starts each warning ("Saved views"); parse checks the parsed file's content
 * @returns {Promise<readonly T[]>}
 */
export async function loadJsonList(filePath, { label, logger, parse }) {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') logger.warn(`${label}: cannot read ${filePath} (${err.message}); starting with none.`);
    return Object.freeze([]);
  }
  let reason;
  try {
    const parsed = parse(JSON.parse(raw));
    if (parsed.ok) return parsed.value;
    reason = parsed.reason;
  } catch (err) {
    reason = err.message;
  }
  const backup = `${filePath}.bad`;
  await fs.copyFile(filePath, backup).catch(() => undefined);
  logger.warn(`${label}: ${filePath} is damaged (${reason}); starting with none. The old file was kept as ${backup}.`);
  return Object.freeze([]);
}
