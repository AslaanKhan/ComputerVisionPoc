// The app's log on this PC, for finding out what went wrong: two files of limited size, no secrets.
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';

const MAX_BYTES = 2 * 1024 * 1024;

/** @param {string} file @returns {{ info: Function, warn: Function, error: Function }} */
export function createLogFile(file, { maxBytes = MAX_BYTES } = {}) {
  mkdirSync(path.dirname(file), { recursive: true });
  const write = (level) => (text) => {
    try {
      if (existsSync(file) && statSync(file).size > maxBytes) renameSync(file, `${file}.1`);
      appendFileSync(file, `${new Date().toISOString()} ${level} ${text}\n`);
    } catch { /* a full disk must not stop the app */ }
  };
  return Object.freeze({ info: write('info'), warn: write('warn'), error: write('error') });
}
