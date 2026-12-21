// The lab's test set on this computer: saved camera frames (.jpg) and their marks (.json) in one
// folder, outside the project so they are never committed, zipped or deployed. They show people:
// keep the folder private and delete it when the testing is done.
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const MAX_BYTES = 8 * 1024 * 1024;
const NAME = /^[a-z0-9][a-z0-9._-]{0,120}\.(jpg|json)$/;

/** True for names the store accepts: lower-case letters, digits, dots, dashes; .jpg or .json. */
export const isSafeName = (name) => typeof name === 'string' && NAME.test(name) && !name.includes('..');

export const contentType = (name) => (name.endsWith('.jpg') ? 'image/jpeg' : 'application/json');

/** @param {string} dir the folder holding the test set */
export function createStore(dir) {
  const fileOf = (name) => {
    if (!isSafeName(name)) throw Object.assign(new Error('Bad file name'), { status: 400 });
    return path.join(dir, name);
  };
  return Object.freeze({
    dir,
    async list() {
      await mkdir(dir, { recursive: true });
      const names = (await readdir(dir)).filter(isSafeName).sort();
      return Promise.all(names.map(async (name) => {
        const info = await stat(path.join(dir, name));
        return { name, bytes: info.size, saved: info.mtime.toISOString() };
      }));
    },
    read: async (name) => readFile(fileOf(name)),
    async write(name, body) {
      if (body.length > MAX_BYTES) throw Object.assign(new Error('File too large'), { status: 413 });
      if (name.endsWith('.json')) JSON.parse(body.toString('utf8')); // reject broken marks early
      await mkdir(dir, { recursive: true });
      await writeFile(fileOf(name), body);
    },
    remove: async (name) => rm(fileOf(name), { force: true }),
  });
}
