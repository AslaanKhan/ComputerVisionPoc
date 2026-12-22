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
export function createBackgroundTimers({ makeWorker = defaultWorker, now = () => performance.now() } = {}) {
  let worker;
  try {
    worker = makeWorker();
  } catch {
    return pageTimers;
  }
  const due = new Map(); // id → { fn, repeat, ms, at, handle }: handle set once on the page's own timers
  let nextId = 1;
  let onPage = false; // the worker failed (could not load, or errored): the page's own timers took over

  const fire = (id) => {
    const timer = due.get(id);
    if (!timer) return;
    if (timer.repeat) timer.at = now() + timer.ms; else due.delete(id);
    timer.fn();
  };
  const arm = (id, timer, ms) => {
    timer.handle = timer.repeat ? pageTimers.setInterval(() => fire(id), timer.ms) : pageTimers.setTimeout(() => fire(id), ms);
  };
  // A worker that fails would leave every timer silent (and the lab's turns waiting for good): move them
  // to the page's own timers, each with the time it had left.
  worker.onerror = (e) => {
    e?.preventDefault?.();
    if (onPage) return;
    onPage = true;
    for (const [id, timer] of due) arm(id, timer, Math.max(0, timer.at - now()));
  };
  worker.onmessage = ({ data: id }) => { if (!onPage) fire(id); };

  const start = (fn, ms, repeat) => {
    const id = nextId++;
    const timer = { fn, repeat, ms, at: now() + ms, handle: null };
    due.set(id, timer);
    if (onPage) arm(id, timer, ms); else worker.postMessage({ type: repeat ? 'every' : 'once', id, ms });
    return id;
  };
  const clear = (id) => {
    const timer = due.get(id);
    if (!timer) return;
    due.delete(id);
    if (timer.handle !== null) {
      if (timer.repeat) pageTimers.clearInterval(timer.handle); else pageTimers.clearTimeout(timer.handle);
    } else {
      worker.postMessage({ type: 'clear', id });
    }
  };
  return Object.freeze({
    setTimeout: (fn, ms) => start(fn, ms, false),
    clearTimeout: clear,
    setInterval: (fn, ms) => start(fn, ms, true),
    clearInterval: clear,
    get inWorker() { return !onPage; },
  });
}

let shared = null;

/** The page's one set of background timers (made on first use). */
export function backgroundTimers() {
  shared ??= typeof Worker === 'function' ? createBackgroundTimers() : pageTimers;
  return shared;
}
