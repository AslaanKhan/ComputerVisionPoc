// Takes the timeline preview pictures: every camera of every saved recorder, one picture every
// few minutes. Gentle on the recorders: one recorder's cameras are asked one at a time, a camera
// being watched gives its picture from the running live stream instead (no request to the
// recorder), a recorder that does not answer is left alone for a while, and one that rejects
// the login is not asked again until it is edited (Hikvision locks a user after a few).
import { logger as defaultLogger } from '../logger.js';

export const DEFAULT_TICK_MS = 15_000;
/** The camera list (names, online, stream ids) is asked again this often. */
export const CAMERA_LIST_MS = 30 * 60_000;
/** A recorder that did not answer is left alone this long. */
export const FAIL_BACKOFF_MS = 5 * 60_000;
export const PRUNE_EVERY_MS = 60 * 60_000;
const LOGIN_REJECTED = 'AUTH_FAILED';
/** Errors that mean the recorder itself is not answering: the rest of the pass is skipped. */
const RECORDER_DOWN = new Set(['UNREACHABLE', 'TIMEOUT']);

/**
 * @param {{ store: { list: () => readonly object[]|Promise<readonly object[]> },
 *   service: { listCameras: Function, getSnapshot: Function },
 *   previews: Awaited<ReturnType<typeof import('./preview-store.js').createPreviewStore>>,
 *   liveFrame?: (nvr: object, camera: object) => Promise<Buffer|null>,
 *   shrink?: (jpeg: Buffer) => Promise<Buffer>, everyMs: number, keepMs: number, maxBytes: number,
 *   tickMs?: number, now?: () => number, logger?: typeof defaultLogger }} deps
 *   store: the saved recorders (Postgres mode: every org's, allForScheduler)
 */
export function createPreviewScheduler({
  store, service, previews, liveFrame = async () => null, shrink = async (b) => b,
  everyMs, keepMs, maxBytes, tickMs = DEFAULT_TICK_MS, now = Date.now, logger = defaultLogger,
}) {
  /** recorder id -> { running, cameras, camerasAt, blockedUntil, blockedVersion, retryAt: Map } */
  const recorders = new Map();
  let timer = null;
  let stopped = false;
  let lastPrune = -Infinity;
  const controller = new AbortController();

  const stateOf = (nvr) => {
    let s = recorders.get(nvr.id);
    if (!s) {
      s = { running: false, cameras: null, camerasAt: -Infinity, blockedUntil: -Infinity, blockedVersion: null, retryAt: new Map(), failing: new Set() };
      recorders.set(nvr.id, s);
    }
    if (s.blockedVersion !== null && s.blockedVersion !== nvr.updatedAt) {
      s.blockedVersion = null; // edited since its login was rejected: try again
      s.blockedUntil = -Infinity;
    }
    return s;
  };

  /** Rejected login: blocked until the recorder is edited. Not answering: blocked a while. */
  const block = (nvr, s, err) => {
    if (err?.code === LOGIN_REJECTED) {
      s.blockedUntil = Infinity;
      s.blockedVersion = nvr.updatedAt;
      logger.warn(`Timeline pictures: ${nvr.name ?? nvr.id} rejected the login; no more pictures until it is edited.`);
    } else {
      s.blockedUntil = now() + FAIL_BACKOFF_MS;
    }
  };

  /** Says once that a camera's pictures fail (again after it has worked in between). */
  const noteFailure = (nvr, s, camera, err) => {
    if (s.failing.has(camera.cameraNo)) return;
    s.failing.add(camera.cameraNo);
    logger.info(`Timeline pictures: ${nvr.name ?? nvr.id}, camera ${camera.cameraNo}: ${err?.message ?? err}`);
  };

  async function camerasOf(nvr, s) {
    if (s.cameras && now() - s.camerasAt < CAMERA_LIST_MS) return s.cameras;
    s.cameras = await service.listCameras(nvr);
    s.camerasAt = now();
    return s.cameras;
  }

  const isDue = (nvr, s, camera) => camera.online !== false && Boolean(camera.sub?.id)
    && (previews.latest(nvr.id, camera.cameraNo) ?? -Infinity) + everyMs <= now()
    && (s.retryAt.get(camera.cameraNo) ?? -Infinity) <= now();

  /** How a recorder's pictures are taken: 'snapshot', 'live' (only while watched) or 'none'. */
  const modeOf = (nvr) => service.previewMode?.(nvr) ?? 'snapshot';

  /** One picture: from the live stream when it runs, else (mode "snapshot") the sub stream's snapshot. */
  async function takePicture(nvr, camera, mode) {
    const live = await liveFrame(nvr, camera).catch(() => null);
    if (!live && mode !== 'snapshot') return;
    const jpeg = live ?? await service.getSnapshot(nvr, camera.sub.id, { signal: controller.signal });
    await previews.save(nvr.id, camera.cameraNo, now(), await shrink(jpeg));
  }

  async function runRecorder(nvr, s, mode) {
    s.running = true;
    try {
      let cameras;
      try { cameras = await camerasOf(nvr, s); } catch (err) { block(nvr, s, err); return; }
      for (const camera of cameras.filter((c) => isDue(nvr, s, c))) {
        if (stopped) return;
        try {
          await takePicture(nvr, camera, mode);
          s.failing.delete(camera.cameraNo);
        } catch (err) {
          s.retryAt.set(camera.cameraNo, now() + everyMs);
          if (stopped) return;
          noteFailure(nvr, s, camera, err);
          if (err?.code === LOGIN_REJECTED || RECORDER_DOWN.has(err?.code)) { block(nvr, s, err); return; }
        }
      }
    } finally {
      s.running = false;
    }
  }

  async function prune() {
    lastPrune = now();
    try {
      const saved = new Set((await store.list()).map((nvr) => nvr.id));
      const removed = await previews.prune({ now: now(), maxAgeMs: keepMs, maxBytes, keepRecorder: (id) => saved.has(id) });
      if (removed) logger.info(`Timeline pictures: removed ${removed} old picture${removed === 1 ? '' : 's'}.`);
    } catch (err) {
      logger.warn(`Timeline pictures could not be tidied: ${err.message}`);
    }
  }

  /** One round: tidies when due, and starts a pass for every recorder not already in one. */
  async function tick() {
    if (stopped) return;
    if (now() - lastPrune >= PRUNE_EVERY_MS) await prune();
    const runs = [];
    for (const nvr of await store.list()) {
      const s = stateOf(nvr);
      const mode = modeOf(nvr);
      if (mode === 'none' || s.running || s.blockedUntil > now()) continue;
      runs.push(runRecorder(nvr, s, mode));
    }
    const saved = new Set((await store.list()).map((nvr) => nvr.id));
    for (const id of [...recorders.keys()]) if (!saved.has(id)) recorders.delete(id);
    await Promise.all(runs);
  }

  return Object.freeze({
    tick,

    start() {
      if (timer || stopped) return;
      const loop = () => tick().catch((err) => logger.warn(`Timeline pictures: ${err.message}`));
      loop();
      timer = setInterval(loop, tickMs);
      timer.unref?.();
    },

    stop() {
      stopped = true;
      clearInterval(timer);
      timer = null;
      controller.abort();
    },

    /** Per recorder: whether a pass runs, and whether it is held back. */
    status: () => [...recorders.entries()].map(([id, s]) => Object.freeze({
      id, running: s.running, blocked: s.blockedUntil > now(), loginRejected: s.blockedVersion !== null,
    })),
  });
}
