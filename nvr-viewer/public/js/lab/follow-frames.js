// Calls back once for each new frame a <video> shows. `now` is this page's clock (performance.now()):
// the camera's video plays inside its own frame, whose clock (the one requestVideoFrameCallback
// passes) starts later, and mixing the two made every timer run seconds late.
const FALLBACK_FRAME_MS = 40; // browsers without per-frame callbacks are polled at 25 a second
const HIDDEN_POLL_MS = 250; // a hidden page gets no frame callbacks: poll instead, when asked to

/**
 * @param {HTMLVideoElement} video
 * @param {(now: number) => void} onFrame
 * @param {{ whenHidden?: 'skip' | 'poll' }} [options] skip: nothing while the page is hidden (the
 *   panel lab); poll: keep going about four times a second (unattended runners; browsers may still
 *   slow timers in a hidden page, so a watch page is best left visible)
 * @returns {() => void} stops following
 */
export function followFrames(video, onFrame, { whenHidden = 'skip' } = {}) {
  let id = null;
  let poll = null;
  let cancelled = false;
  let lastTime = -1;
  const perFrame = typeof video.requestVideoFrameCallback === 'function';
  const call = () => {
    lastTime = video.currentTime;
    onFrame(performance.now());
  };
  const next = () => {
    if (cancelled) return;
    id = perFrame
      ? video.requestVideoFrameCallback(() => { next(); if (!document.hidden) call(); })
      : setTimeout(() => { next(); if (!document.hidden) call(); }, FALLBACK_FRAME_MS);
  };
  next();
  if (whenHidden === 'poll') {
    poll = setInterval(() => { if (document.hidden && video.currentTime !== lastTime) call(); }, HIDDEN_POLL_MS);
  }
  return () => {
    cancelled = true;
    if (perFrame) video.cancelVideoFrameCallback(id); else clearTimeout(id);
    if (poll) clearInterval(poll);
  };
}
