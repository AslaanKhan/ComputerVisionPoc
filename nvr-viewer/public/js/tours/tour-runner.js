// The clock of a running tour: which screen is shown and when the next one comes. It waits while
// someone looks (the pointer moves over the wall) or uses the wall (a click, a key); it carries on
// by itself a minute after the last use, so a kiosk never stays stuck. Pause stops it until Resume.
// Pure: the caller ticks it and gives the time, so it is tested without timers.

/** The pointer moved over the wall this recently: someone is looking, so the page stays. */
export const LOOK_HOLD_MS = 4000;
/** After a click or key on the wall, the tour waits this long without use before carrying on. */
export const USE_HOLD_MS = 60_000;

/**
 * @typedef {{ index: number, count: number, remainingSecs: number, state: 'running'|'looking'|'using'|'paused'|'empty' }} RunnerStatus
 *   looking: the pointer is over the wall; using: someone clicked or typed there; empty: nothing to show.
 */

/**
 * @param {{ secs: number, count: () => number, onShow: (index: number) => void, now?: () => number }} opts
 *   count: how many screens the tour has right now (cameras come and go); onShow: show that screen
 */
export function createTourRunner({ secs, count, onShow, now = Date.now }) {
  const periodMs = secs * 1000;
  let index = 0;
  let remainingMs = periodMs;
  let lastTick = now();
  let lastLook = -Infinity;
  let lastUse = -Infinity;
  let paused = false;

  const holdState = (t) => {
    if (t - lastUse < USE_HOLD_MS) return 'using';
    if (t - lastLook < LOOK_HOLD_MS) return 'looking';
    return null;
  };

  /** Moves by `delta` screens (wrapping) and shows that screen with a full period. */
  function go(delta) {
    const n = count();
    index = n > 0 ? (((index + delta) % n) + n) % n : 0;
    remainingMs = periodMs;
    onShow(index);
  }

  return Object.freeze({
    start() { index = 0; remainingMs = periodMs; lastTick = now(); onShow(0); },
    /** Call often (twice a second); moves on when the current screen has had its time. */
    tick() {
      const t = now();
      const elapsed = Math.max(0, t - lastTick);
      lastTick = t;
      if (paused || holdState(t) || count() === 0) return;
      remainingMs -= elapsed;
      if (remainingMs <= 0) go(1);
    },
    next: () => go(1),
    previous: () => go(-1),
    /** The pointer moved over the wall. */
    noteLook() { lastLook = now(); },
    /** A click, tap or key on the wall. */
    noteUse() { lastUse = now(); },
    pause() { paused = true; },
    /** Carries on at once, also after a click on the wall. */
    resume() { paused = false; lastUse = -Infinity; lastLook = -Infinity; lastTick = now(); },
    isPaused: () => paused,
    /** @returns {RunnerStatus} */
    status() {
      const n = count();
      let state = paused ? 'paused' : (holdState(now()) ?? 'running');
      if (n === 0) state = 'empty';
      return { index: n ? Math.min(index, n - 1) : 0, count: n, remainingSecs: Math.max(0, Math.ceil(remainingMs / 1000)), state };
    },
  });
}
