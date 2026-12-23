// What the app remembers on this PC (who is signed in, which recorders are the same, the windows'
// places): one file, encrypted by Windows for the person signed in to it (Electron safeStorage).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** The file can be locked for a moment (a virus scanner, a backup): written again after this long. */
const RETRY_MS = 1000;

/** @typedef {{ encryptString: (text: string) => Buffer, decryptString: (data: Buffer) => string }} Cipher */

/** Written beside and moved into place, so a power cut leaves the old file or the new one, never half of one. */
function writeWhole(file, data) {
  mkdirSync(path.dirname(file), { recursive: true });
  const beside = `${file}.new`;
  writeFileSync(beside, data, { mode: 0o600 });
  renameSync(beside, file);
}

/** Moves an unreadable file out of the way instead of deleting it. */
const setAside = (file) => renameSync(file, `${file}.unreadable-${Date.now()}`);

/**
 * @param {{ file: string, cipher: Cipher, logger?: { warn: Function }, retryMs?: number }} opts
 * @returns {{ get: (key: string) => any, set: (key: string, value: unknown) => void }}
 */
export function createStateFile({ file, cipher, logger = { warn() {} }, retryMs = RETRY_MS }) {
  let values = {};
  let written = '';
  if (existsSync(file)) {
    try {
      written = cipher.decryptString(readFileSync(file));
      values = JSON.parse(written);
    } catch (err) {
      logger.warn(`What the app remembered could not be read, so it starts afresh: ${err.message}`);
      written = '';
      values = {};
      setAside(file);
    }
  }
  let retry = null;
  /** What could not be written stays in memory and is written with the next change or a moment later. */
  function save() {
    clearTimeout(retry);
    const text = JSON.stringify(values);
    if (text === written) return;
    try {
      writeWhole(file, cipher.encryptString(text));
      written = text;
    } catch (err) {
      logger.warn(`What the app remembers could not be written, so it is tried again: ${err.message}`);
      retry = setTimeout(save, retryMs);
      retry.unref?.();
    }
  }
  return Object.freeze({
    get: (key) => values[key],
    set(key, value) {
      const { [key]: _old, ...rest } = values;
      values = value === undefined ? rest : { ...values, [key]: value };
      save();
    },
  });
}

/**
 * The key of this PC's recorder passwords. It has its own file, written once: losing it would lose them.
 * @param {{ file: string, cipher: Cipher, makeKey: () => string }} opts
 * @returns {{ key: string, isNew: boolean }} isNew: there was none, or Windows could not open it any more
 */
export function readEngineKey({ file, cipher, makeKey }) {
  if (existsSync(file)) {
    try {
      return { key: cipher.decryptString(readFileSync(file)), isNew: false };
    } catch {
      setAside(file);
    }
  }
  const key = makeKey();
  writeWhole(file, cipher.encryptString(key));
  return { key, isNew: true };
}
