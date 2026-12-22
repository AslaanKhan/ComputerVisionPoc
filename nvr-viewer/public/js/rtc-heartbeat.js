/**
 * Tells the server that a low-delay tile is still being watched. Once WebRTC carries the video,
 * go2rtc's WebSocket (which the server counts viewers by) is closed, so without this the server
 * would think nobody watches and could drop the camera's stream. Beats go to POST api/live-presence
 * (behind the app's login) only while the tile is in low delay; leaving low delay or the page
 * says so at once.
 */

/** How often a watching tile reports; the server forgets a viewer after about 25 s of silence. */
export const BEAT_MS = 10_000;

/** A random 16-hex-digit id for this tile, as the server expects. */
export function newViewerId(random = (n) => crypto.getRandomValues(new Uint8Array(n))) {
  return Array.from(random(8), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * @param {{ stream: string, viewer?: string, send: (body: object, opts: { last: boolean }) => void,
 *   everyMs?: number, every?: (fn: () => void, ms: number) => unknown, cancel?: (t: unknown) => void }} deps
 *   send: posts the JSON body (last: the page may be going away, use keepalive)
 * @returns {{ update: (delay: string) => void, stop: () => void }}
 */
export function createHeartbeat({
  stream, viewer = newViewerId(), send, everyMs = BEAT_MS,
  every = (fn, ms) => setInterval(fn, ms), cancel = (t) => clearInterval(t),
}) {
  let timer = null;
  const beat = (watching, last = false) => {
    try { send({ stream, viewer, watching }, { last }); } catch { /* the next beat retries */ }
  };
  const quiet = (last) => {
    if (timer === null) return;
    cancel(timer);
    timer = null;
    beat(false, last);
  };
  return {
    update(delay) {
      if (delay !== 'low') { quiet(false); return; }
      if (timer !== null) return;
      beat(true);
      timer = every(() => beat(true), everyMs);
    },
    stop: () => quiet(true),
  };
}
