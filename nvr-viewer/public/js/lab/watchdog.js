// Deadlines and pauses for the lab's work that may never finish. A WebGPU run on a lost graphics device,
// or a worker that stopped answering, leaves a promise pending for good; everything queued behind it
// then waits too. withDeadline gives such a step a time limit, so the caller can give up on it and
// rebuild what was stuck. createPause spaces out retries after repeated failures, so a layer of the lab
// rests while the AI is away and carries on by itself when it is back (no page reload).
// Plain JavaScript: works in pages, workers and Node tests.

/** A step that did not finish in its time: what was running it should be thrown away and made again. */
export class StuckError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StuckError';
  }
}

/** True for a StuckError, also one that crossed a worker boundary as { name, message }. */
export const isStuck = (err) => err?.name === 'StuckError';

/**
 * The promise, or a StuckError after `ms`. The step itself cannot be cancelled; its late answer is ignored.
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} message said by the StuckError
 * @param {{ setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [timers]
 * @returns {Promise<T>}
 */
export function withDeadline(promise, ms, message, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let timer = null;
  const late = new Promise((_, reject) => {
    timer = setTimer(() => reject(new StuckError(message)), ms);
  });
  return Promise.race([promise, late]).finally(() => clearTimer(timer));
}

/**
 * Rest after repeated failures: after `failures` in a row, pause for `firstMs`, doubling at each further
 * pause up to `maxMs`. A success resets it.
 * @param {{ failures?: number, firstMs?: number, maxMs?: number }} [options]
 */
export function createPause({ failures = 3, firstMs = 5000, maxMs = 60000 } = {}) {
  let count = 0;
  let until = 0;
  let nextMs = firstMs;
  return Object.freeze({
    /** One more failure; returns how long the pause it started lasts (0 when it did not start one). */
    failed(now) {
      count += 1;
      if (count < failures) return 0;
      const ms = nextMs;
      until = now + ms;
      nextMs = Math.min(maxMs, nextMs * 2);
      count = 0;
      return ms;
    },
    ok() {
      count = 0;
      until = 0;
      nextMs = firstMs;
    },
    paused: (now) => now < until,
    leftMs: (now) => Math.max(0, until - now),
    until: () => until,
  });
}
