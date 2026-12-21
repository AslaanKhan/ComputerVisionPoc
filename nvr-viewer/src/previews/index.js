// Timeline preview pictures, put together: the picture ledger on disk, the scheduler that fills
// it and the way pictures are taken from live video. Off unless NVR_APP_PREVIEWS=1.
import { createPreviewStore } from './preview-store.js';
import { createPreviewScheduler } from './scheduler.js';
import { createShrinker, PREVIEW_WIDTH } from './shrink.js';
import { streamName } from '../nvr-service.js';
import { logger as defaultLogger } from '../logger.js';

const MIN_GAP_MS = 10 * 60_000;
const GAP_INTERVALS = 3;

/** How far from a hovered time a picture may be and still be shown. @param {number} everySecs */
export const maxGapMs = (everySecs) => Math.max(MIN_GAP_MS, GAP_INTERVALS * everySecs * 1000);

/**
 * A picture from a camera's live video, when someone watches it (go2rtc makes it from the running
 * stream: nothing is asked of the recorder). The sub stream first, then the main one.
 * @param {{ streamConsumers: (name: string) => Promise<number|null>,
 *   frameJpeg: (name: string, opts: { width: number }) => Promise<Buffer|null> }} media
 * @returns {(nvr: { id: string }, camera: { main?: { id: string }, sub?: { id: string } }) => Promise<Buffer|null>}
 */
export function createLiveFrame(media) {
  return async (nvr, camera) => {
    for (const stream of [camera.sub, camera.main]) {
      if (!stream?.id) continue;
      const name = streamName(nvr.id, stream.id);
      if (!((await media.streamConsumers(name)) > 0)) continue;
      const jpeg = await media.frameJpeg(name, { width: PREVIEW_WIDTH });
      if (jpeg) return jpeg;
    }
    return null;
  };
}

/**
 * @param {{ settings: { enabled: boolean, dir: string, everySecs: number, keepDays: number, maxMb: number },
 *   store: object, service: object, media: object, ffmpegBin: string, logger?: typeof defaultLogger }} deps
 * @returns {Promise<{ store: object, scheduler: ReturnType<typeof createPreviewScheduler>, settings: object }|null>}
 *   null when previews are off
 */
export async function createPreviews({ settings, store, service, media, ffmpegBin, logger = defaultLogger }) {
  if (!settings.enabled) return null;
  const previews = await createPreviewStore({ dir: settings.dir });
  const scheduler = createPreviewScheduler({
    store, service, previews, logger,
    liveFrame: createLiveFrame(media),
    shrink: createShrinker({ ffmpegBin }),
    everyMs: settings.everySecs * 1000,
    keepMs: settings.keepDays * 24 * 3600 * 1000,
    maxBytes: settings.maxMb * 1024 * 1024,
  });
  return { store: previews, scheduler, settings };
}
