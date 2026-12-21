// The page side of frame-worker.js: one worker per lab core (per watched video). Requests with an
// answer return a promise; how many of each kind are on their way is counted, so the core can skip a
// frame instead of piling requests up when the worker falls behind.

/**
 * @param {{ onSession?: (status: object) => void, onStill?: (info: { ms: number, count: number }) => void }} [options]
 */
export function createFrameLink({ onSession = () => {}, onStill = () => {} } = {}) {
  const worker = new Worker(new URL('./frame-worker.js', import.meta.url), { type: 'module' });
  const pending = new Map(); // id → { resolve, reject, type }
  const inFlight = new Map(); // type → count
  let nextId = 1;
  let closed = false;

  const bump = (type, by) => inFlight.set(type, Math.max(0, (inFlight.get(type) ?? 0) + by));

  worker.onmessage = ({ data }) => {
    if (data.type === 'session') { onSession(data.status); return; }
    if (data.type === 'still') { onStill(data); return; }
    const job = pending.get(data.id);
    if (!job) { data.bitmap?.close?.(); return; }
    pending.delete(data.id);
    bump(job.type, -1);
    if (data.type === 'error') job.reject(new Error(data.message)); else job.resolve(data);
  };
  worker.onerror = (e) => {
    e.preventDefault();
    for (const job of pending.values()) job.reject(new Error(e.message || 'frame worker error'));
    pending.clear();
    inFlight.clear();
  };

  /** A request with an answer; the bitmaps in `transfer` are handed over (or closed when that fails). */
  function ask(type, message, transfer = []) {
    if (closed) {
      transfer.forEach((b) => b.close?.());
      return Promise.reject(new Error('closed'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject, type });
      bump(type, 1);
      try {
        worker.postMessage({ ...message, type, id }, transfer);
      } catch (err) {
        pending.delete(id);
        bump(type, -1);
        transfer.forEach((b) => b.close?.());
        reject(err);
      }
    });
  }

  /** A message without an answer. */
  function post(type, message = {}, transfer = []) {
    if (closed) { transfer.forEach((b) => b.close?.()); return; }
    try {
      worker.postMessage({ ...message, type }, transfer);
    } catch {
      transfer.forEach((b) => b.close?.());
    }
  }

  return Object.freeze({
    ask,
    post,
    inFlight: (type) => inFlight.get(type) ?? 0,
    close() {
      if (closed) return;
      closed = true;
      for (const job of pending.values()) job.reject(new Error('closed'));
      pending.clear();
      worker.terminate();
    },
  });
}
