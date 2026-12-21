// Small JPEG pictures for the findings database, one file each in <findings>/thumbs/. Names are made
// here (f- for faces, s- for sightings, p- for a sighting's further pictures, then random hex) and
// checked strictly when read back, so a request can never reach a file outside the folder.
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const THUMB_NAME = /^[fsp]-[a-f0-9]{20}\.jpg$/;
export const THUMB_URL = '/lab-findings/thumbs/';
const KINDS = Object.freeze({ face: 'f', sighting: 's', picture: 'p' });

export const isThumbName = (name) => typeof name === 'string' && THUMB_NAME.test(name);
export const thumbUrl = (name) => (name ? `${THUMB_URL}${name}` : null);

const notFound = () => Object.assign(new Error('No such picture'), { status: 404 });

/** @param {string} dir the thumbs folder */
export function createThumbs(dir) {
  mkdirSync(dir, { recursive: true });
  const fileOf = (name) => {
    if (!isThumbName(name)) throw notFound();
    return path.join(dir, name);
  };

  /** Writes the bytes under a new name and returns the name. */
  async function save(kind, bytes) {
    const name = `${KINDS[kind]}-${randomBytes(10).toString('hex')}.jpg`;
    await writeFile(fileOf(name), bytes, { flag: 'wx' });
    return name;
  }

  /** Removes the named files; null entries and missing files are skipped. */
  async function remove(names) {
    await Promise.all(names.filter(isThumbName).map((n) => rm(fileOf(n), { force: true })));
  }

  async function read(name) {
    try {
      return await readFile(fileOf(name));
    } catch (err) {
      if (err.code === 'ENOENT') throw notFound();
      throw err;
    }
  }

  async function list() {
    const names = (await readdir(dir)).filter(isThumbName);
    return Promise.all(names.map(async (name) => {
      const info = await stat(fileOf(name));
      return { name, bytes: info.size, modified: info.mtimeMs };
    }));
  }

  /** Removes files no row points at, if older than `graceMs` (a picture saved just before its row). */
  async function sweep(referenced, now, graceMs) {
    const stray = (await list()).filter((f) => !referenced.has(f.name) && f.modified < now - graceMs);
    await remove(stray.map((f) => f.name));
    return stray.length;
  }

  return Object.freeze({ dir, save, remove, read, list, sweep });
}
