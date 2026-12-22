// Shared plumbing of the JSON repositories: an atomic file write and a write queue.
import { promises as fs } from 'node:fs';
import path from 'node:path';

/**
 * Writes `data` as pretty JSON: a temp file beside the target (mode 600), then a rename, so a
 * crash never leaves half a file.
 * @param {string} filePath
 * @param {unknown} data
 * @returns {Promise<void>}
 */
export async function writeJsonAtomic(filePath, data) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fs.rename(tmp, filePath);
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
