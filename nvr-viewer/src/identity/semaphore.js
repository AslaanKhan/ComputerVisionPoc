// A counting semaphore with a bounded first-come-first-served queue. Password hashing uses it so a
// sign-in flood cannot run more than a few argon2 hashes (about 20 MB each) at once (spec §10.2).

/** Thrown by run() when the queue is full; callers answer "busy, try again" (HTTP 503). */
export class SemaphoreFullError extends Error {
  constructor() { super('too many operations waiting'); this.name = 'SemaphoreFullError'; this.code = 'BUSY'; }
}

/**
 * @param {{ max: number, maxQueue?: number, onFull?: () => Error }} options
 *   onFull: builds the error thrown when the queue is full (default SemaphoreFullError)
 * @returns {{ run: <T>(task: () => Promise<T>) => Promise<T>, stats: () => { active: number, waiting: number } }}
 */
export function createSemaphore({ max, maxQueue = Infinity, onFull = () => new SemaphoreFullError() }) {
  if (!Number.isInteger(max) || max < 1) throw new RangeError('semaphore max must be a positive integer');
  let active = 0;
  /** @type {Array<() => void>} */
  const waiting = [];

  const acquire = () => {
    if (active < max) {
      active += 1;
      return Promise.resolve();
    }
    if (waiting.length >= maxQueue) return Promise.reject(onFull());
    return new Promise((resolve) => waiting.push(resolve)); // the slot is handed over by release()
  };

  const release = () => {
    const next = waiting.shift();
    if (next) next();
    else active -= 1;
  };

  const run = async (task) => {
    await acquire();
    try {
      return await task();
    } finally {
      release();
    }
  };

  return Object.freeze({ run, stats: () => ({ active, waiting: waiting.length }) });
}
