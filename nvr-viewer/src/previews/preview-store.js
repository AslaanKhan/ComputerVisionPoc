// The picture ledger for recordings' timeline previews: one small JPEG per camera every few
// minutes, kept on disk as <dir>/<recorder id>/<camera no>/<time in ms>.jpg with an in-memory
// index (rebuilt from the folder at start). Old pictures are pruned by age and total size.
import { promises as fs } from 'node:fs';
import path from 'node:path';

const NVR_ID_RE = /^[a-f0-9]{8}$/;
const CAMERA_DIR_RE = /^\d{1,3}$/;
const FILE_RE = /^(\d{1,15})\.jpg$/;
const MAX_CAMERA_NO = 256;
/** A preview is about 15 KB; anything this big is not one. */
export const MAX_PREVIEW_BYTES = 512 * 1024;

/** @typedef {{ at: number, bytes: number, file: string }} PreviewEntry */

const isJpeg = (buf) => Buffer.isBuffer(buf) && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8;

function check(nvrId, cameraNo, at) {
  if (!NVR_ID_RE.test(String(nvrId))) throw new Error('Invalid recorder id.');
  if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > MAX_CAMERA_NO) throw new Error('Invalid camera number.');
  if (!Number.isInteger(at) || at < 0) throw new Error('Invalid time.');
}

/** Index of the first entry at or after `at` in a list sorted by time. */
function firstAtOrAfter(list, at) {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid].at < at) lo = mid + 1; else hi = mid;
  }
  return lo;
}

/**
 * @param {{ dir: string }} opts
 */
export async function createPreviewStore({ dir }) {
  /** "nvrId:cameraNo" -> entries sorted by time */
  const index = new Map();
  const keyOf = (nvrId, cameraNo) => `${nvrId}:${cameraNo}`;
  const listOf = (nvrId, cameraNo) => index.get(keyOf(nvrId, cameraNo)) ?? [];

  const insert = (nvrId, cameraNo, entry) => {
    const key = keyOf(nvrId, cameraNo);
    const list = index.get(key) ?? [];
    const i = firstAtOrAfter(list, entry.at);
    if (list[i]?.at === entry.at) list[i] = entry; else list.splice(i, 0, entry);
    index.set(key, list);
  };

  async function load() {
    await fs.mkdir(dir, { recursive: true });
    for (const nvrId of (await fs.readdir(dir)).filter((n) => NVR_ID_RE.test(n))) {
      const cams = await fs.readdir(path.join(dir, nvrId)).catch(() => []);
      for (const cam of cams.filter((c) => CAMERA_DIR_RE.test(c))) {
        const folder = path.join(dir, nvrId, cam);
        for (const name of await fs.readdir(folder).catch(() => [])) {
          // A picture half written when the app stopped: never finished, so not kept.
          if (name.endsWith('.jpg.part')) { await fs.rm(path.join(folder, name), { force: true }); continue; }
          const at = Number(FILE_RE.exec(name)?.[1]);
          if (!Number.isInteger(at)) continue;
          const file = path.join(folder, name);
          const { size } = await fs.stat(file).catch(() => ({ size: -1 }));
          if (size > 0) insert(nvrId, Number(cam), { at, bytes: size, file });
        }
      }
    }
  }

  async function removeEntry(key, entry) {
    await fs.rm(entry.file, { force: true });
    const list = index.get(key);
    const i = list ? list.indexOf(entry) : -1;
    if (i >= 0) list.splice(i, 1);
    if (list && !list.length) index.delete(key);
  }

  function usage() {
    let files = 0;
    let bytes = 0;
    for (const list of index.values()) { files += list.length; bytes += list.reduce((n, e) => n + e.bytes, 0); }
    return { files, bytes };
  }

  await load();

  return Object.freeze({
    dir,

    /** Saves one picture (replacing one at the same time). @returns {Promise<PreviewEntry>} */
    async save(nvrId, cameraNo, at, jpeg) {
      check(nvrId, cameraNo, at);
      if (!isJpeg(jpeg)) throw new Error('Not a JPEG picture.');
      if (jpeg.length > MAX_PREVIEW_BYTES) throw new Error('The picture is too large for a preview.');
      const folder = path.join(dir, nvrId, String(cameraNo));
      await fs.mkdir(folder, { recursive: true });
      const file = path.join(folder, `${at}.jpg`);
      const temp = `${file}.part`;
      await fs.writeFile(temp, jpeg);
      await fs.rename(temp, file);
      const entry = Object.freeze({ at, bytes: jpeg.length, file });
      insert(nvrId, cameraNo, entry);
      return entry;
    },

    /** The picture closest to `at`, if one is within `maxGapMs`. @returns {PreviewEntry|null} */
    nearest(nvrId, cameraNo, at, maxGapMs) {
      const list = listOf(nvrId, cameraNo);
      const i = firstAtOrAfter(list, at);
      const candidates = [list[i - 1], list[i]].filter(Boolean);
      const best = candidates.sort((a, b) => Math.abs(a.at - at) - Math.abs(b.at - at))[0];
      return best && Math.abs(best.at - at) <= maxGapMs ? best : null;
    },

    /** @param {PreviewEntry} entry @returns {Promise<Buffer>} */
    read: (entry) => fs.readFile(entry.file),

    /** Times of the pictures of a camera between two times (ms). @returns {number[]} */
    times(nvrId, cameraNo, from, to) {
      const list = listOf(nvrId, cameraNo);
      const out = [];
      for (let i = firstAtOrAfter(list, from); i < list.length && list[i].at <= to; i += 1) out.push(list[i].at);
      return out;
    },

    /** When a camera's newest picture was taken, or null. */
    latest: (nvrId, cameraNo) => listOf(nvrId, cameraNo).at(-1)?.at ?? null,

    /** How many pictures are kept, and their bytes. */
    usage,

    /**
     * Removes pictures of removed recorders, then those older than maxAgeMs, then the oldest
     * until the total is at most maxBytes. @returns {Promise<number>} how many were removed
     */
    async prune({ now, maxAgeMs, maxBytes, keepRecorder = () => true }) {
      let removed = 0;
      for (const [key, list] of [...index.entries()]) {
        const nvrId = key.split(':')[0];
        const gone = keepRecorder(nvrId) ? list.filter((e) => e.at < now - maxAgeMs) : [...list];
        for (const entry of gone) { await removeEntry(key, entry); removed += 1; }
      }
      for (const nvrId of (await fs.readdir(dir).catch(() => [])).filter((n) => NVR_ID_RE.test(n) && !keepRecorder(n))) {
        await fs.rm(path.join(dir, nvrId), { recursive: true, force: true });
      }
      let { bytes } = usage();
      if (bytes <= maxBytes) return removed;
      const all = [...index.entries()].flatMap(([key, list]) => list.map((entry) => ({ key, entry })))
        .sort((a, b) => a.entry.at - b.entry.at);
      for (const { key, entry } of all) {
        if (bytes <= maxBytes) break;
        await removeEntry(key, entry);
        bytes -= entry.bytes;
        removed += 1;
      }
      return removed;
    },
  });
}
