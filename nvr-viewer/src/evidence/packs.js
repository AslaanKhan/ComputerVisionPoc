// Evidence packs: a saved recording, its SHA-256, an export certificate and (when asked) a
// watermarked copy, bundled as one zip to hand to the police or an insurer. Packs are built one
// at a time, in the order asked, so a watermark (a re-encode) never takes more than one core.
// Each pack is "<id>.zip" with its record "<id>.json" beside it (the record kept by the evidence
// repository, src/repos/evidence.json.js); ids are checked against one pattern before any path is built.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { buildPack } from './build-pack.js';
import { recorderFacts } from './certificate.js';
import { ZipTooLargeError } from './zip.js';
import { parseClock } from '../recordings/clock.js';
import { PACK_ID_RE } from './pack-id.js';
import { createEvidenceRecordsJson } from '../repos/evidence.json.js';

export { PACK_ID_RE };
export const MAX_KEPT_PACKS = 50;
/** Packs waiting behind the one being built. */
export const MAX_WAITING = 5;
const GB = 1024 ** 3;
const MIN_FREE_BYTES = GB;
const FINAL_STATES = new Set(['done', 'failed']);

/** A refusal the web layer turns into a plain answer (see evidence-routes.js). */
export class EvidenceError extends Error {
  /** @param {'UNAVAILABLE'|'BUSY'|'LIMIT'|'NOT_FOUND'|'VALIDATION'} code @param {string} message */
  constructor(code, message) {
    super(message);
    this.name = 'EvidenceError';
    this.code = code;
  }
}

const pad = (n) => String(n).padStart(2, '0');
const stampOf = (ms) => {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
};
/** "YYYYMMDDTHHMMSS" as "YYYY-MM-DDTHH:MM:SS". */
const clockOfStamp = (s) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}`;

/** The name a pack downloads as. @param {{ cameraNo: number, stamp: string }} pack */
export const packDownloadName = (pack) => `evidence-camera${pack.cameraNo}-${pack.stamp}.zip`;

const view = (p) => Object.freeze({
  id: p.id, clipId: p.clipId, nvrId: p.nvrId, cameraNo: p.cameraNo, stamp: p.stamp, state: p.state, step: p.step ?? '',
  watermark: p.watermark, exportedBy: p.exportedBy, createdAt: p.createdAt, finishedAt: p.finishedAt ?? null,
  size: p.size ?? 0, files: p.files ?? [], error: p.error ?? '',
});

/** The plain words for a failure; the details go to the log. */
function failureText(err) {
  if (err instanceof ZipTooLargeError) return err.message;
  if (/watermark/i.test(err?.message ?? '')) return 'The watermark could not be added. Try again, or make the pack without a watermark.';
  return 'The pack could not be made. Check that the saved video still exists, then try again.';
}

/**
 * @param {{ dir: string, clips: { status: Function, file: Function, available: Function }, notes: { read: Function },
 *   ffmpegBin: string, fontFile: string|null, appVersion: string, logger?: { warn: Function, info?: Function },
 *   now?: () => number, statfsFn?: typeof fs.statfs, spawnFn?: Function, setPriority?: Function, maxKept?: number,
 *   records?: ReturnType<typeof createEvidenceRecordsJson>, bindRecords?: () => ReturnType<typeof createEvidenceRecordsJson>,
 *   eachOrg?: (fn: () => Promise<void>) => Promise<void>, meter?: import('../tenancy/usage-meter.js').UsageMeter|null }} deps
 *   `records`: where pack records are kept (the JSON evidence repository on `dir` by default).
 *   `bindRecords`: the records bound to the org this code runs for now (Postgres: the request's or startup
 *   org's scope). Each pack keeps the binding it was made or loaded with, so the queue, which runs on after
 *   its first request, saves every pack in its own org. Default: `records`.
 *   `eachOrg`: runs the start-up load once per org, each in that org's scope (Postgres); default: once.
 *   `meter` (Postgres): a pack must fit the plan's storage before it is queued (TenancyError LIMIT_REACHED),
 *   and holds its expected size there while it waits and is built; a finished pack's bytes are counted (a
 *   failed one gives the place back), and given back when it is deleted. Without it: unlimited.
 */
export async function createEvidencePacks({
  dir, clips, notes, ffmpegBin, fontFile, appVersion, logger = { warn() {} }, now = Date.now, statfsFn = fs.statfs,
  spawnFn, setPriority, maxKept = MAX_KEPT_PACKS, records = createEvidenceRecordsJson({ dir, logger }),
  bindRecords = () => records, eachOrg = (fn) => fn(), meter = null,
}) {
  /** id -> pack record (all of them: waiting, building, done, failed) */
  const packs = new Map();
  /** id -> the records bound to the pack's own org (see bindRecords) */
  const stores = new Map();
  /** id -> the pack's place in the storage of the org that asked for it (usage-meter.js), until it is built */
  const places = new Map();
  const queue = [];
  let running = null;
  let idle = Promise.resolve();

  const zipPath = (id) => path.join(dir, `${id}.zip`);
  const workPath = (id) => path.join(dir, `${id}.work`);

  const save = (pack) => (stores.get(pack.id) ?? records).save(view(pack));

  /** Reads the records left by earlier runs; a pack an earlier run did not finish is marked failed. */
  async function load() {
    await eachOrg(loadRecords);
    const names = await fs.readdir(dir).catch(() => []);
    const leftovers = names.filter((n) => n.endsWith('.work') || n.endsWith('.zip.part'));
    await Promise.all(leftovers.map((n) => fs.rm(path.join(dir, n), { recursive: true, force: true }).catch(() => undefined)));
  }

  /** The records of one org (or all, in JSON mode). */
  async function loadRecords() {
    const store = bindRecords();
    for (const pack of await store.loadAll()) {
      stores.set(pack.id, store);
      try {
        if (!FINAL_STATES.has(pack.state)) {
          Object.assign(pack, { state: 'failed', step: '', error: 'The server restarted before this pack was finished. Make it again.' });
          await save(pack);
        }
        packs.set(pack.id, pack);
      } catch (err) {
        logger.warn(`Evidence pack record ${pack.id}.json could not be read: ${err.message}`);
      }
    }
  }

  async function freeBytes() {
    try { const s = await statfsFn(dir); return Number(s.bavail) * Number(s.bsize); } catch { return Infinity; }
  }

  /** What the saved video holds, from its id and the note made when it was saved. */
  async function clipFacts(clip) {
    const note = await notes.read(clip.id);
    const stamp = clip.id.split('_')[3];
    const start = note?.start ?? clip.meta?.start ?? clockOfStamp(stamp);
    const end = note?.end ?? clip.meta?.end ?? null;
    return {
      cameraNo: note?.cameraNo ?? clip.meta?.cameraNo ?? clip.source, start: parseClock(start) === null ? null : start,
      end: parseClock(end) === null ? null : end, stamp, recorderName: note?.recorderName ?? '',
      startedAt: note?.startedAt ?? null,
    };
  }

  async function checkRoom(spec, clipSize) {
    if (queue.length >= MAX_WAITING) throw new EvidenceError('BUSY', `${MAX_WAITING} packs are already waiting. Wait for them to finish.`);
    if (packs.size >= maxKept) throw new EvidenceError('LIMIT', `There are already ${maxKept} evidence packs. Delete some first.`);
    const needed = clipSize * (spec.watermark ? 3 : 1) + MIN_FREE_BYTES;
    if ((await freeBytes()) < needed) throw new EvidenceError('LIMIT', "The server's disk is too full to make this pack. Delete saved videos or packs first.");
    if (spec.watermark && !fontFile) {
      throw new EvidenceError('UNAVAILABLE', 'A watermark needs a font on the server, and none was found. Make the pack without a watermark, or ask your installer to set NVR_APP_WATERMARK_FONT.');
    }
    if (spec.watermark && !(await clips.available()).available) {
      throw new EvidenceError('UNAVAILABLE', 'A watermark needs ffmpeg on the server, and it was not found. Make the pack without a watermark.');
    }
  }

  async function build(pack) {
    const found = await clips.file(pack.clipId);
    if (!found) throw new Error('the saved video is gone');
    const result = await buildPack({
      spec: pack, clipPath: found.path, facts: pack.facts, recorder: pack.recorder, workDir: workPath(pack.id), outPath: zipPath(pack.id),
      onStep: (step) => { pack.step = step; },
      deps: { ffmpegBin, fontFile, appVersion, now, spawnFn, setPriority },
    });
    Object.assign(pack, { state: 'done', step: '', size: result.size, files: result.files });
  }

  async function runNext() {
    const pack = queue.shift();
    if (!pack) return;
    running = pack;
    pack.state = 'building';
    try {
      await build(pack);
    } catch (err) {
      logger.warn(`Evidence pack ${pack.id} failed: ${err?.message ?? err}`);
      Object.assign(pack, { state: 'failed', step: '', error: failureText(err) });
    }
    const place = places.get(pack.id);
    places.delete(pack.id);
    if (pack.state === 'done') {
      await place?.settle({ bytes: pack.size ?? 0 })
        .catch((err) => logger.warn(`Evidence pack ${pack.id}: its size was not counted: ${err?.code ?? err?.message}`));
    } else {
      place?.release();
    }
    pack.finishedAt = now();
    await save(pack).catch((err) => logger.warn(`Evidence pack ${pack.id} record not saved: ${err.message}`));
    running = null;
    await runNext();
  }

  const kick = () => { if (!running) idle = runNext(); };

  /**
   * Queues a pack for a saved recording.
   * @param {{ clipId: string, watermark: boolean, exportedBy: string, exportedByVerified?: boolean, cameraName: string,
   *   nvr: object|null }} req  exportedByVerified: the exporter is the signed-in principal, not a typed name
   */
  async function create({ clipId, watermark, exportedBy, exportedByVerified = false, cameraName, nvr }) {
    const clip = await clips.status(clipId);
    if (!clip || clip.state !== 'done') throw new EvidenceError('NOT_FOUND', 'That saved video is not ready, or does not exist.');
    if (clip.kind !== 'rec') throw new EvidenceError('VALIDATION', 'Evidence packs are made from saved recordings (Save as MP4).');
    await checkRoom({ watermark }, clip.size ?? 0);
    // The pack's place in the plan's storage, held until it is built (or given back if it is not).
    const place = (await meter?.bind()?.reserve({ bytes: (clip.size ?? 0) * (watermark ? 2 : 1) })) ?? null;
    let queued = false;
    try {
      return await queuePack({ clip, watermark, exportedBy, exportedByVerified, cameraName, nvr, place, onQueued: () => { queued = true; } });
    } finally {
      // Once queued, the pack's build settles or gives back the place.
      if (!queued) place?.release();
    }
  }

  /** create() once the pack's place is held. */
  async function queuePack({ clip, watermark, exportedBy, exportedByVerified, cameraName, nvr, place, onQueued }) {
    const facts = await clipFacts(clip);
    const createdAt = now();
    const pack = {
      id: `ev_${stampOf(createdAt)}_${randomBytes(4).toString('hex')}`, clipId: clip.id, nvrId: clip.nvrId, cameraNo: facts.cameraNo,
      stamp: facts.stamp, state: 'waiting', step: '', watermark, exportedBy, exportedByVerified, cameraName, createdAt,
      facts, recorder: recorderFacts(nvr, facts.recorderName),
    };
    packs.set(pack.id, pack);
    stores.set(pack.id, bindRecords());
    if (place) places.set(pack.id, place);
    queue.push(pack);
    onQueued();
    await save(pack);
    kick();
    return view(pack);
  }

  const status = (id) => (PACK_ID_RE.test(String(id)) && packs.has(id) ? view(packs.get(id)) : null);

  /** Newest first. */
  const list = () => [...packs.values()].sort((a, b) => b.createdAt - a.createdAt).map(view);

  /** Where a finished pack is on disk, or null. */
  async function file(id) {
    const pack = PACK_ID_RE.test(String(id)) ? packs.get(id) : null;
    if (pack?.state !== 'done') return null;
    try { const s = await fs.stat(zipPath(id)); return Object.freeze({ path: zipPath(id), size: s.size, name: packDownloadName(pack) }); } catch { return null; }
  }

  /** @returns {Promise<boolean>} false when there was none */
  async function remove(id) {
    const pack = PACK_ID_RE.test(String(id)) ? packs.get(id) : null;
    if (!pack) return false;
    if (pack === running) throw new EvidenceError('BUSY', 'This pack is being made. Wait for it to finish, then delete it.');
    const waiting = queue.indexOf(pack);
    if (waiting >= 0) queue.splice(waiting, 1);
    packs.delete(id);
    stores.delete(id);
    places.get(id)?.release();
    places.delete(id);
    if (pack.state === 'done') await meter?.bind()?.freed(pack.size ?? 0);
    await Promise.all([fs.rm(zipPath(id), { force: true }).catch(() => undefined), records.remove(id)]);
    return true;
  }

  await load();
  return Object.freeze({
    create, status, list, file, remove,
    /** Whether a watermark can be offered here (a font was found). */
    watermarkReady: () => Boolean(fontFile),
    /** Resolves once nothing is being built (tests). */
    settled: () => idle,
  });
}
