// Timers for the lab that keep their pace while the page is hidden. A hidden tab's setTimeout and
// setInterval run at most once a second (measured: the watch page's 250 ms poll fell to 1 frame a
// second in a background tab), and after five minutes hidden Chrome may slow chained ones to once a
// minute. Timers kept by a dedicated worker are not slowed (timer-worker.js); the page hears each one
// as a message, which is not slowed either. Where no worker can be made, the page's own timers are used.
// One worker per page, shared by every caller.

/**
 * @typedef {{ setTimeout: (fn: () => void, ms: number) => number, clearTimeout: (id: number) => void,
 *   setInterval: (fn: () => void, ms: number) => number, clearInterval: (id: number) => void, inWorker: boolean }} Timers
 */

const pageTimers = Object.freeze({
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (id) => globalThis.clearTimeout(id),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (id) => globalThis.clearInterval(id),
  inWorker: false,
});

const defaultWorker = () => new Worker(new URL('./timer-worker.js', import.meta.url), { type: 'module' });

/**
 * Timers run by `worker` (made by `makeWorker`); the page's own when it cannot be made.
 * @param {{ makeWorker?: () => { postMessage: Function, onmessage: Function | null } }} [options]
 * @returns {Timers}
 */
export function createBackgroundTimers({ makeWorker = defaultWorker } = {}) {
  let worker;
  try {
    worker = makeWorker();
  } catch {
    return pageTimers;
  }
  const due = new Map(); // id → { fn, repeat }
  let nextId = 1;
  worker.onmessage = ({ data: id }) => {
    const timer = due.get(id);
    if (!timer) return;
    if (!timer.repeat) due.delete(id);
    timer.fn();
  };
  const start = (fn, ms, repeat) => {
    const id = nextId++;
    due.set(id, { fn, repeat });
    worker.postMessage({ type: repeat ? 'every' : 'once', id, ms });
    return id;
  };
  const clear = (id) => {
    if (!due.delete(id)) return;
    worker.postMessage({ type: 'clear', id });
  };
  return Object.freeze({
    setTimeout: (fn, ms) => start(fn, ms, false),
    clearTimeout: clear,
    setInterval: (fn, ms) => start(fn, ms, true),
    clearInterval: clear,
    inWorker: true,
  });
}

let shared = null;

/** The page's one set of background timers (made on first use). */
export function backgroundTimers() {
  shared ??= typeof Worker === 'function' ? createBackgroundTimers() : pageTimers;
  return shared;
}
