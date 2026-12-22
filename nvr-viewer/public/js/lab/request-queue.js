// The page's side of the requests to the detection worker (detector.js). Every request has a time limit:
// a worker that stops answering (a WebGPU run that never ends, a lost graphics device) fails its
// requests with a StuckError and is reported through onStuck, so the detector can make a new worker,
// instead of the lab waiting for good. At most `maxInFlight` requests are in the worker at once; the
// rest wait here, at most `maxWaiting` of them, and when more arrive the oldest waiting one is dropped
// (its pictures closed): a look at an old frame is worth nothing once a newer one is asked for.
// Plain JavaScript, no browser needed (tests pass fake timers and a fake `send`).
import { StuckError } from './watchdog.js';

/** A request dropped before it was sent, because newer ones were waiting. */
export class DroppedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'DroppedError';
  }
}

const closeAll = (transfer) => transfer.forEach((t) => { try { t?.close?.(); } catch { /* already closed */ } });

/**
 * @param {{ send: (message: object, transfer: object[]) => void, maxInFlight?: number, maxWaiting?: number,
 *   timeoutMs?: (type: string) => number, onStuck?: (type: string) => void, now?: () => number,
 *   setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, keep?: (message: object) => boolean }} options
 *   keep: requests never dropped while waiting (e.g. loading another detector)
 */
export function createRequestQueue({
  send, maxInFlight = 8, maxWaiting = 4, timeoutMs = () => 15000, onStuck = () => {}, now = () => performance.now(),
  setTimer = setTimeout, clearTimer = clearTimeout, keep = () => false,
}) {
  const inFlight = new Map(); // id → { message, resolve, reject, timer, sentAt }
  let waiting = [];
  let nextId = 1;

  function start(job) {
    const id = nextId++;
    const ms = timeoutMs(job.message.type);
    const timer = setTimer(() => {
      if (!inFlight.delete(id)) return;
      job.reject(new StuckError(`the detection worker did not answer (${job.message.type}) in ${Math.round(ms / 1000)} s`));
      onStuck(job.message.type);
      pump();
    }, ms);
    inFlight.set(id, { ...job, timer, sentAt: now() });
    try {
      send({ ...job.message, id }, job.transfer);
    } catch (err) {
      clearTimer(timer);
      inFlight.delete(id);
      closeAll(job.transfer); // not handed over, so still ours to free
      job.reject(err);
      pump();
    }
  }

  function pump() {
    while (waiting.length && inFlight.size < maxInFlight) {
      const [next, ...rest] = waiting;
      waiting = rest;
      start(next);
    }
  }

  /** Drops the oldest waiting requests that may be dropped, until at most maxWaiting wait. */
  function trim() {
    while (waiting.length > maxWaiting) {
      const old = waiting.find((j) => !keep(j.message));
      if (!old) return;
      waiting = waiting.filter((j) => j !== old);
      closeAll(old.transfer);
      old.reject(new DroppedError('skipped: newer pictures were waiting'));
    }
  }

  /** Sends a request (or queues it); resolves with the worker's answer. `transfer` is handed over. */
  function ask(message, transfer = []) {
    return new Promise((resolve, reject) => {
      const job = { message, transfer, resolve, reject };
      if (inFlight.size < maxInFlight) {
        start(job);
        return;
      }
      waiting = [...waiting, job];
      trim();
    });
  }

  /** The worker's answer to request `id`; false when it is no longer awaited (timed out, or failed). */
  function settle(id, ok, value) {
    const job = inFlight.get(id);
    if (!job) return false;
    inFlight.delete(id);
    clearTimer(job.timer);
    if (ok) job.resolve(value); else job.reject(value);
    pump();
    return true;
  }

  /** Fails every request, sent or waiting (e.g. the worker is being replaced). */
  function failAll(err) {
    const sent = [...inFlight.values()];
    inFlight.clear();
    sent.forEach((job) => { clearTimer(job.timer); job.reject(err); });
    const queued = waiting;
    waiting = [];
    queued.forEach((job) => { closeAll(job.transfer); job.reject(err); });
  }

  /** How long the oldest request in the worker has waited for its answer (0 when none); slow `keep` ones (loading) left out. */
  function oldestMs() {
    let oldest = Infinity;
    for (const job of inFlight.values()) if (!keep(job.message)) oldest = Math.min(oldest, job.sentAt);
    return oldest === Infinity ? 0 : now() - oldest;
  }

  return Object.freeze({ ask, settle, failAll, oldestMs, inFlight: () => inFlight.size, waiting: () => waiting.length });
}
