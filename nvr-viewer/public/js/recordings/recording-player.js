// The player of the Recordings page: the page's own (buffered-player.js) wherever the server keeps the
// recording for a while (converted there when this browser cannot play the camera's own video), else the one
// that plays it straight from the recorder (player.js). One of them at a time; the page need not know which.
import { createBufferedPlayer } from './buffered-player.js';
import { createPlayer } from './player.js';
import { canFeed } from './video-feed.js';

/**
 * @param {HTMLElement} stage
 * @param {Parameters<typeof createPlayer>[1] & Pick<Parameters<typeof createBufferedPlayer>[1], 'onward'|'onSound'> & {
 *   openVideo: (from: number, signal: AbortSignal, isConverted: boolean) => Promise<{ start: number, body: ReadableStream<Uint8Array> }>, isBuffered: () => boolean, cameraKey: () => string,
 *   onKind: () => void }} deps
 *   isBuffered: whether the server can send this recorder's recordings; onKind: the other player took over
 */
export function createRecordingPlayer(stage, { openVideo, isBuffered, cameraKey, onKind, onward, onSound, ...common }, {
  makeBuffered = createBufferedPlayer, makeDirect = createPlayer, isSupported = canFeed(),
} = {}) {
  /** Cameras whose video this browser cannot play as it is; and those the server could not convert either. */
  const converted = new Set();
  const unplayable = new Set();
  const buffered = makeBuffered(stage, {
    ...common, open: (from, signal) => openVideo(from, signal, converted.has(cameraKey())), onward, onSound,
    onUnplayable: (from) => {
      if (!converted.has(cameraKey())) { converted.add(cameraKey()); current.play(from); return; }
      unplayable.add(cameraKey());
      choose();
      onKind();
      current.play(from);
    },
  });
  const direct = makeDirect(stage, common);
  let current = direct;

  const usesBuffer = () => isSupported && isBuffered() && !unplayable.has(cameraKey());
  function choose() {
    const next = usesBuffer() ? buffered : direct;
    if (next === current) return;
    const rate = current.speed();
    current.stop();
    current = next;
    current.setSpeed(rate);
    if (current === direct) onSound(false);
  }

  return Object.freeze({
    /** Whether speed and pause are this page's own here (they work for every recorder then). */
    usesBuffer,
    play: (secs) => { choose(); return current.play(secs); },
    pause: () => current.pause(),
    resume: () => current.resume(),
    jump: (secs) => current.jump(secs),
    setSpeed: (rate) => current.setSpeed(rate),
    speed: () => current.speed(),
    position: () => current.position(),
    isActive: () => current.isActive(),
    isPaused: () => current.isPaused(),
    video: () => current.video(),
    setMuted: (on) => buffered.setMuted(on),
    isMuted: () => buffered.isMuted(),
    stop: () => current.stop(),
  });
}
