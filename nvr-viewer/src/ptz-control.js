// Camera move/zoom on top of the drivers: remembers what each camera can do, and makes sure a
// camera never keeps turning when the person stops (or their browser goes away).
import { NO_PTZ } from './drivers/ptz.js';

/** A move lasts this long unless the browser repeats it (it does while a button is held). */
export const PTZ_HOLD_MS = 1_200;
/** What a camera can do is asked again after this long, or when its recorder is edited. */
export const PTZ_CAPS_TTL_MS = 6 * 60 * 60 * 1000;
/** Pause between capability questions, so a busy recorder is not flooded. */
export const PTZ_PROBE_GAP_MS = 1_000;
/** Waits before trying a failed automatic stop again (a camera must not be left turning). */
export const PTZ_STOP_RETRY_MS = Object.freeze([300, 1_000, 3_000]);

const sameVector = (a, b) => a && b && a.pan === b.pan && a.tilt === b.tilt && a.zoom === b.zoom;
const STOP = Object.freeze({ pan: 0, tilt: 0, zoom: 0 });

/**
 * @param {{ service: { ptzCapabilities: Function, ptzMove: Function }, logger?: { warn: Function },
 *   now?: () => number, sleep?: (ms: number) => Promise<void>, setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout, holdMs?: number, gapMs?: number }} deps
 */
export function createPtzControl({
  service, logger = { warn() {} }, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  setTimer = setTimeout, clearTimer = clearTimeout, holdMs = PTZ_HOLD_MS, gapMs = PTZ_PROBE_GAP_MS,
}) {
  /** nvr id -> { version, at, caps: Map<cameraNo, caps>, running: Promise|null } */
  const recorders = new Map();
  /** "nvrId:cameraNo" -> { vector, timer } */
  const moving = new Map();
  /** "nvrId:cameraNo" -> the last command sent, so a stop can never overtake the move before it. */
  const queues = new Map();

  const entryFor = (nvr) => {
    const cur = recorders.get(nvr.id);
    if (cur && cur.version === nvr.updatedAt && now() - cur.at < PTZ_CAPS_TTL_MS) return cur;
    const fresh = { version: nvr.updatedAt, at: now(), caps: new Map(), running: null };
    recorders.set(nvr.id, fresh);
    return fresh;
  };

  /** Asks each camera in turn; a camera that cannot be asked counts as "cannot move". */
  async function probe(nvr, entry, cameraNos) {
    for (const cameraNo of cameraNos) {
      if (entry.caps.has(cameraNo)) continue;
      try {
        entry.caps.set(cameraNo, await service.ptzCapabilities(nvr, cameraNo));
      } catch (err) {
        // Not remembered: a busy or unreachable recorder is asked again next time.
        logger.warn(`Move/zoom check for camera ${cameraNo} on ${nvr.name}: ${err.message}`);
      }
      await sleep(gapMs);
    }
  }

  /**
   * What each camera can do. Asks the recorder once (one camera at a time) and remembers the answers.
   * @param {object} nvr @param {number[]} cameraNos
   * @returns {Promise<Record<number, { move: boolean, zoom: boolean }|null>>} null: could not be asked
   */
  async function capabilities(nvr, cameraNos) {
    const entry = entryFor(nvr);
    const missing = cameraNos.filter((n) => !entry.caps.has(n));
    if (missing.length) {
      // One question at a time per recorder: a second caller waits for the first run, then asks what is left.
      const run = (entry.running ?? Promise.resolve()).catch(() => undefined).then(() => probe(nvr, entry, missing));
      entry.running = run;
      try { await run; } finally { if (entry.running === run) entry.running = null; }
    }
    return Object.fromEntries(cameraNos.map((n) => [n, entry.caps.get(n) ?? null]));
  }

  /** Sends one command, after the previous command for the same camera has finished. */
  const send = (nvr, cameraNo, vector, previous) => {
    const key = `${nvr.id}:${cameraNo}`;
    const run = (queues.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => service.ptzMove(nvr, cameraNo, vector, previous ?? null));
    queues.set(key, run);
    const settle = () => { if (queues.get(key) === run) queues.delete(key); };
    run.then(settle, settle);
    return run;
  };

  /** Stops a camera now (also when its hold time runs out). */
  async function stop(nvr, cameraNo) {
    const key = `${nvr.id}:${cameraNo}`;
    const cur = moving.get(key);
    if (cur) clearTimer(cur.timer);
    moving.delete(key);
    await send(nvr, cameraNo, STOP, cur?.vector);
  }

  /** The automatic stop when a hold runs out: tried again a few times, since a lost stop leaves a camera turning. */
  async function stopForSure(nvr, cameraNo) {
    const previous = moving.get(`${nvr.id}:${cameraNo}`)?.vector;
    for (let attempt = 0; ; attempt += 1) {
      try {
        if (attempt === 0) await stop(nvr, cameraNo);
        else await send(nvr, cameraNo, STOP, previous);
        return;
      } catch (err) {
        if (moving.has(`${nvr.id}:${cameraNo}`)) return; // a new move took over; it has its own stop
        if (attempt >= PTZ_STOP_RETRY_MS.length) throw err;
        logger.warn(`Stopping camera ${cameraNo} on ${nvr.name} failed (${err.message}); trying again.`);
        await sleep(PTZ_STOP_RETRY_MS[attempt]);
      }
    }
  }

  /**
   * Moves a camera for a short while; repeating the same move keeps it going without asking the
   * recorder again. Refused for a camera that is not known to move or zoom.
   * @param {object} nvr @param {number} cameraNo @param {{ pan: number, tilt: number, zoom: number }} vector
   * @returns {Promise<boolean>} false when the camera cannot move
   */
  async function move(nvr, cameraNo, vector) {
    const caps = (await capabilities(nvr, [cameraNo]))[cameraNo] ?? NO_PTZ;
    const wantsTurn = vector.pan !== 0 || vector.tilt !== 0;
    if ((wantsTurn && !caps.move) || (vector.zoom !== 0 && !caps.zoom)) return false;
    if (!wantsTurn && vector.zoom === 0) { await stop(nvr, cameraNo); return true; }
    const key = `${nvr.id}:${cameraNo}`;
    const cur = moving.get(key);
    if (cur) clearTimer(cur.timer);
    const timer = setTimer(() => {
      stopForSure(nvr, cameraNo).catch((err) => logger.warn(`Could not stop camera ${cameraNo} on ${nvr.name}: ${err.message}`));
    }, holdMs);
    timer.unref?.();
    const entry = { vector, timer };
    moving.set(key, entry);
    if (sameVector(cur?.vector, vector)) return true;
    try {
      await send(nvr, cameraNo, vector, cur?.vector);
    } catch (err) {
      // Not moving after all: the next repeat sends the move again instead of assuming it runs.
      // The hold timer stays, so a half-applied move is still stopped.
      if (moving.get(key) === entry) moving.set(key, { vector: null, timer });
      throw err;
    }
    return true;
  }

  return Object.freeze({
    capabilities, move, stop,
    /** Forgets a removed recorder. */
    forget: (id) => recorders.delete(id),
  });
}
