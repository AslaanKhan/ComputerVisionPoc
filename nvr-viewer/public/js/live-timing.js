/**
 * How long each live tile takes to show its first picture, and how far behind the live edge it
 * then plays, reported to the server for the technical tools (Status & help). Fire and forget:
 * a report that fails is simply lost.
 */
import { api } from './api.js';

/** The buffer delay is sampled once, this long after the first picture (the player has settled). */
export const BUFFER_SAMPLE_MS = 10_000;

/**
 * How far behind the newest video it has received the player shows, in ms; null without video.
 * @param {{ buffered: { length: number, end: (i: number) => number }, currentTime: number }|null} video
 * @returns {number|null}
 */
export function bufferLagMs(video) {
  if (!video?.buffered?.length) return null;
  const lag = video.buffered.end(video.buffered.length - 1) - video.currentTime;
  return Math.max(0, Math.round(lag * 1000));
}

/**
 * @param {{ now?: () => number, send?: (body: object) => void, later?: (fn: () => void, ms: number) => void }} [deps]
 */
export function createLiveTiming({
  now = () => performance.now(),
  send = (body) => { api.reportLive(body).catch(() => {}); },
  later = (fn, ms) => setTimeout(fn, ms),
} = {}) {
  const starts = new WeakMap(); // player frame -> when its current start began

  return Object.freeze({
    /** A player frame starts (or starts again) loading a live stream. @param {object} frame */
    started(frame) { starts.set(frame, now()); },

    /**
     * The player shows its first picture: reports the time once per start, then one buffer sample.
     * @param {object} frame @param {string} stream @param {() => object|null} videoOf  the player's <video>
     */
    firstFrame(frame, stream, videoOf) {
      const began = starts.get(frame);
      if (began === undefined || !stream) return;
      starts.delete(frame);
      send({ stream, firstFrameMs: Math.round(now() - began) });
      later(() => {
        let lag = null;
        try { lag = bufferLagMs(videoOf()); } catch { /* the player is gone */ }
        if (lag !== null) send({ stream, bufferMs: lag });
      }, BUFFER_SAMPLE_MS);
    },
  });
}
