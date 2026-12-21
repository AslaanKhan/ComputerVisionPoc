// Keeps one outside program running (the watcher browser, the SSH tunnel): starts it, and when it
// exits starts it again after 2 s, then 4, 8 … up to 60 s; a run that lasted a minute or more
// resets the wait. `restart()` stops a program that hangs so it starts again.

export const MIN_DELAY_MS = 2000;
export const MAX_DELAY_MS = 60_000;
export const STABLE_MS = 60_000;

/** The wait before the next start: 2 s, then doubling up to 60 s; back to 2 s after a long run. */
export function nextDelay(prev, ranMs, { min = MIN_DELAY_MS, max = MAX_DELAY_MS, stableMs = STABLE_MS } = {}) {
  if (!prev || ranMs >= stableMs) return min;
  return Math.min(prev * 2, max);
}

/**
 * @param {{ name: string, spawn: () => { pid?: number, on: (event: 'exit'|'error', fn: Function) => void },
 *   kill: (child: object) => void | Promise<void>, now?: () => number, timers?: typeof globalThis,
 *   log?: (line: string) => void, min?: number, max?: number, stableMs?: number }} options
 */
export function createKeeper({ name, spawn, kill, now = Date.now, timers = globalThis, log = () => {}, min = MIN_DELAY_MS, max = MAX_DELAY_MS, stableMs = STABLE_MS }) {
  let child = null;
  let wanted = false;
  let timer = null;
  let delay = 0;
  let startedAt = 0;
  const info = { restarts: 0, lastExit: null, nextStartAt: null, pid: null, startedAt: null };

  function launch() {
    timer = null;
    info.nextStartAt = null;
    if (!wanted) return;
    startedAt = now();
    info.startedAt = startedAt;
    let me;
    try {
      me = spawn();
    } catch (err) {
      return exited(null, `could not start: ${err.message}`);
    }
    child = me;
    info.pid = me.pid ?? null;
    let done = false;
    const onEnd = (why) => { if (!done) { done = true; exited(me, why); } };
    me.on('exit', (code, signal) => onEnd(`exited (${signal ?? code})`));
    me.on('error', (err) => onEnd(`failed: ${err.message}`));
    return undefined;
  }

  function exited(me, why) {
    if (me && child !== me) return;
    child = null;
    info.pid = null;
    info.lastExit = { at: now(), why };
    if (!wanted) return;
    delay = nextDelay(delay, now() - startedAt, { min, max, stableMs });
    info.restarts += 1;
    info.nextStartAt = now() + delay;
    log(`${name} ${why}; starting again in ${Math.round(delay / 1000)} s`);
    timer = timers.setTimeout(launch, delay);
  }

  return Object.freeze({
    start() {
      if (wanted) return;
      wanted = true;
      delay = 0;
      launch();
    },
    async stop() {
      wanted = false;
      timers.clearTimeout(timer);
      timer = null;
      info.nextStartAt = null;
      const me = child;
      child = null;
      info.pid = null;
      if (me) await kill(me);
    },
    /** Ends a running program on purpose (it hangs); it starts again after the usual wait. */
    async restart(why) {
      const me = child;
      if (!me) return;
      log(`${name}: ${why}; restarting it`);
      await kill(me);
    },
    status: () => ({ running: child !== null, wanted, ...info }),
  });
}
