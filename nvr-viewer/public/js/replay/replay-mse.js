// Plays a replay snapshot (init segment + kept fragments) in a <video> of this page, with Media
// Source Extensions, the same way go2rtc's player plays the live stream.

/** One buffer holding the init segment and the fragments, in order. @param {Uint8Array} init @param {Uint8Array[]} chunks */
export function joinBytes(init, chunks) {
  const total = chunks.reduce((n, c) => n + c.byteLength, init.byteLength);
  const out = new Uint8Array(total);
  out.set(init, 0);
  chunks.reduce((at, c) => { out.set(c, at); return at + c.byteLength; }, init.byteLength);
  return out;
}

/** Whether this browser can play this replay here. @param {string} mime */
export function canPlayHere(mime) {
  const MS = globalThis.ManagedMediaSource ?? globalThis.MediaSource;
  return Boolean(MS?.isTypeSupported?.(mime));
}

/**
 * Plays a snapshot from its start. Calls onReady once it plays, onError with a plain reason.
 * @param {HTMLVideoElement} video @param {import('./replay-buffer.js').ReplaySnapshot} snap
 * @param {{ onReady: () => void, onError: (message: string) => void }} on
 * @returns {() => void} stops and frees the video's memory
 */
export function playSnapshot(video, snap, { onReady, onError }) {
  const MS = globalThis.ManagedMediaSource ?? globalThis.MediaSource;
  if (!MS || !canPlayHere(snap.mime)) {
    onError('This browser cannot play the kept video of this camera.');
    return () => undefined;
  }
  const source = new MS();
  const url = URL.createObjectURL(source);
  let stopped = false;
  video.disableRemotePlayback = true; // needed by ManagedMediaSource (Safari)
  video.src = url;
  source.addEventListener('sourceopen', () => {
    URL.revokeObjectURL(url);
    if (stopped) return;
    try {
      const buffer = source.addSourceBuffer(snap.mime);
      buffer.mode = 'segments';
      buffer.addEventListener('updateend', () => {
        if (stopped) return;
        try { source.endOfStream(); } catch { /* already ended */ }
        const start = video.buffered.length ? Math.max(video.buffered.start(0), snap.startAt) : snap.startAt;
        video.currentTime = start;
        video.play().then(onReady, () => onReady()); // a refused autoplay still shows the first frame
      }, { once: true });
      buffer.appendBuffer(joinBytes(snap.init, snap.chunks));
    } catch {
      onError('The kept video could not be played. Try again, or open Recordings.');
    }
  }, { once: true });

  return () => {
    stopped = true;
    video.pause();
    video.removeAttribute('src');
    video.load(); // lets the browser free the media buffer now
  };
}
