// The lab's way to the TensorRT service (nvr-ai-service, on this PC only): D-FINE, YuNet and SFace run
// there on the NVIDIA card, several times faster than WebGPU in the browser. Loaded by the detection
// worker from /nvr/lab-tools/ (so only the lab dev server serves it; the app's image never holds it).
// Everything here is optional: when the service is not running, still warming up, busy or gone, `has()`
// says no or `run()` throws, and the worker uses WebGPU as before. Protocol: nvr-ai-service/PROTOCOL.md.
//
//   const native = createNativeClient();   // fetches { url, token } from the dev server, then connects
//   if (native.has('dfine', 640, 2)) { const { out } = await native.run('dfine', 640, 2, [rgbaA, rgbaB], { compact: true }); }
//   const { out, index } = await native.look('rfdetr', 640, rgba, { compact: true }); // one picture, batched
// It reconnects by itself (the service may start after the lab, or restart with a new token).
// look() is how many cameras share the card: pictures asked for in the same moment, or while an earlier
// batch is still out, go together as one batch (up to the largest engine the service offers, 8 for RF-DETR),
// and up to `pipeline` batches are out at once, so the next batch is ready the moment the card is free.

const MAGIC = [0x4e, 0x56, 0x41, 0x31]; // "NVA1"
const OPEN = 1;
const RETRY_MIN_MS = 2000;
const RETRY_MAX_MS = 10000; // the service is tried again at least this often while it is away (the lab uses WebGPU meanwhile)
const REQUEST_TIMEOUT_MS = 3000; // longer than any run (four 640 pictures take about 0.1 s)
const MAX_TIMEOUTS = 2; // this many in a row: the connection is dropped and made again
const PIPELINE = 2; // batches out at once per model and size: one on the card, the next waiting behind it
const enc = new TextEncoder();
const dec = new TextDecoder();

/** One binary frame: magic, header length, JSON header, padding to 8 bytes, then the parts one after another. */
export function frame(header, parts) {
  const h = enc.encode(JSON.stringify(header));
  const start = Math.ceil((8 + h.length) / 8) * 8;
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const buf = new Uint8Array(start + total);
  buf.set(MAGIC);
  new DataView(buf.buffer).setUint32(4, h.length, true);
  buf.set(h, 8);
  let at = start;
  for (const p of parts) {
    buf.set(p instanceof Uint8Array ? p : new Uint8Array(p.buffer, p.byteOffset, p.byteLength), at);
    at += p.byteLength;
  }
  return buf;
}

/** A result frame: its header and each output as { dims, data: Float32Array } (views, no copies). */
export function readFrame(buffer) {
  const bytes = new Uint8Array(buffer);
  if (bytes.length < 8 || MAGIC.some((m, i) => bytes[i] !== m)) throw new Error('not a service frame');
  const len = new DataView(buffer).getUint32(4, true);
  const header = JSON.parse(dec.decode(bytes.subarray(8, 8 + len)));
  const start = Math.ceil((8 + len) / 8) * 8;
  const out = {};
  for (const o of header.outputs ?? []) out[o.name] = { dims: o.shape, data: new Float32Array(buffer, start + o.offset, o.bytes / 4) };
  return { header, out };
}

/** Thrown when the service cannot take a request now; the caller uses WebGPU instead. */
export class NativeUnavailable extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'NativeUnavailable';
    this.code = code;
  }
}

const keyOf = (op, size, batch) => `${op}_${size}x${batch}`;

/**
 * @param {{ sessionUrl?: string, WebSocketImpl?: typeof WebSocket, fetchImpl?: typeof fetch,
 *   now?: () => number, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout, timeoutMs?: number }} [options]
 */
export function createNativeClient({
  sessionUrl = '/lab-ai/session', WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch?.bind(globalThis),
  now = () => performance.now(), setTimer = setTimeout, clearTimer = clearTimeout, timeoutMs = REQUEST_TIMEOUT_MS,
  pipeline = PIPELINE, defer = queueMicrotask,
} = {}) {
  let ws = null;
  let offer = null; // the welcome: which sizes and batches have engines
  let nextId = 1;
  let retryMs = RETRY_MIN_MS;
  let retryTimer = null;
  let connecting = null;
  let closed = false;
  let timeouts = 0;
  const pending = new Map(); // id → { resolve, reject, timer }
  const coolUntil = new Map(); // shape key → time it may be asked again (warming up, busy)
  const lanes = new Map(); // "op|size|compact" → { queue: [{ picture, resolve, reject }], out: number, due: boolean }

  function failAll(code) {
    for (const [id, p] of pending) {
      clearTimer(p.timer);
      p.reject(new NativeUnavailable(code));
      pending.delete(id);
    }
  }

  function later() {
    if (closed || retryTimer) return;
    retryTimer = setTimer(() => { retryTimer = null; connect(); }, retryMs);
    retryMs = Math.min(RETRY_MAX_MS, retryMs * 2);
  }

  function onText(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'welcome') return;
    if (msg.type !== 'error' || !pending.has(msg.id)) return;
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    clearTimer(p.timer);
    if (msg.retryAfterMs && p.key) coolUntil.set(p.key, now() + msg.retryAfterMs);
    p.reject(new NativeUnavailable(msg.code, msg.message));
  }

  function onBinary(buffer) {
    let result;
    try { result = readFrame(buffer); } catch { return; }
    const p = pending.get(result.header.id);
    if (!p) return;
    pending.delete(result.header.id);
    clearTimer(p.timer);
    timeouts = 0;
    p.resolve(result);
  }

  async function session() {
    const res = await fetchImpl(sessionUrl, { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) throw new NativeUnavailable('not_running');
    const body = await res.json();
    if (typeof body?.url !== 'string' || typeof body?.token !== 'string') throw new NativeUnavailable('not_running');
    return body;
  }

  /** One attempt; resolves true once the service has said welcome. Failing ones try again later by themselves. */
  function connect() {
    if (closed) return Promise.resolve(false);
    if (ws?.readyState === OPEN && offer) return Promise.resolve(true);
    connecting ??= (async () => {
      try {
        const { url, token } = await session();
        const sock = new WebSocketImpl(url);
        sock.binaryType = 'arraybuffer';
        const welcomed = await new Promise((resolve) => {
          sock.onopen = () => sock.send(JSON.stringify({ type: 'hello', token, v: 1 }));
          sock.onmessage = (e) => {
            if (typeof e.data !== 'string') return;
            try { const m = JSON.parse(e.data); if (m.type === 'welcome') { offer = m; resolve(true); } } catch { /* not for us */ }
          };
          sock.onerror = () => resolve(false);
          sock.onclose = () => resolve(false);
        });
        if (!welcomed || closed) { sock.close(); throw new NativeUnavailable('not_running'); }
        ws = sock;
        retryMs = RETRY_MIN_MS;
        timeouts = 0;
        sock.onmessage = (e) => (typeof e.data === 'string' ? onText(e.data) : onBinary(e.data));
        sock.onclose = () => {
          if (ws === sock) { ws = null; offer = null; }
          failAll('closed');
          later();
        };
        return true;
      } catch {
        ws = null;
        offer = null;
        later();
        return false;
      } finally {
        connecting = null;
      }
    })();
    return connecting;
  }

  const cool = (op, size, batch) => (coolUntil.get(keyOf(op, size, batch)) ?? 0) > now();

  /** The engine batches the service offers for this shape and that are not cooling down. */
  function batchesOf(op, size) {
    if (!offer || ws?.readyState !== OPEN) return [];
    const batches = offer.ops?.[op]?.batches?.[String(size)] ?? [];
    return batches.filter((b) => !cool(op, size, b));
  }

  /**
   * Whether a request of this shape would be taken now: connected, an engine holds that many pictures (a
   * batch without its own engine runs padded on the next bigger one), and neither is cooling down.
   */
  function has(op, size, batch) {
    if (cool(op, size, batch)) return false;
    return batchesOf(op, size).some((b) => b >= batch);
  }

  /**
   * Runs `op` on pictures given as RGBA bytes (ImageData.data, size × size each). Resolves with the
   * model's outputs; rejects with NativeUnavailable (use WebGPU) when the service cannot do it now.
   */
  function run(op, size, batch, pictures, { compact = false } = {}) {
    if (!has(op, size, batch)) return Promise.reject(new NativeUnavailable('unavailable'));
    const id = nextId++;
    const key = keyOf(op, size, batch);
    const header = { id, op, size, batch, input: 'rgba8', ...(compact ? { outputs: 'compact' } : {}) };
    return new Promise((resolve, reject) => {
      const timer = setTimer(() => {
        if (!pending.delete(id)) return;
        reject(new NativeUnavailable('timeout'));
        timeouts += 1;
        if (timeouts >= MAX_TIMEOUTS) ws?.close(); // a stuck connection: make a new one
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, key });
      try {
        ws.send(frame(header, pictures));
      } catch (err) {
        pending.delete(id);
        clearTimer(timer);
        reject(new NativeUnavailable('send_failed', err?.message));
      }
    });
  }

  /** Sends what waits in a lane: the largest offered batch it fills, while fewer than `pipeline` are out. */
  function flush(lane, op, size, compact) {
    lane.due = false;
    while (lane.queue.length && lane.out < pipeline) {
      const fits = batchesOf(op, size).filter((b) => b <= lane.queue.length);
      if (!fits.length) {
        lane.queue.splice(0).forEach((p) => p.reject(new NativeUnavailable('unavailable')));
        return;
      }
      const part = lane.queue.splice(0, Math.max(...fits));
      lane.out += 1;
      run(op, size, part.length, part.map((p) => p.picture), { compact }).then(
        (result) => part.forEach((p, index) => p.resolve({ ...result, index })),
        (err) => part.forEach((p) => p.reject(err)),
      ).finally(() => {
        lane.out -= 1;
        flush(lane, op, size, compact);
      });
    }
  }

  /**
   * One picture (RGBA bytes, size × size), run together with the others asked for now or while the lane's
   * batches are out. Resolves with the batch's { header, out } and this picture's `index` in it; rejects
   * with NativeUnavailable (use WebGPU) when the service cannot take it.
   */
  function look(op, size, picture, { compact = false } = {}) {
    if (!has(op, size, 1)) return Promise.reject(new NativeUnavailable('unavailable'));
    const key = `${op}|${size}|${compact}`;
    if (!lanes.has(key)) lanes.set(key, { queue: [], out: 0, due: false });
    const lane = lanes.get(key);
    return new Promise((resolve, reject) => {
      lane.queue.push({ picture, resolve, reject });
      if (!lane.due) {
        lane.due = true; // pictures asked for in this same moment join one batch
        defer(() => flush(lane, op, size, compact));
      }
    });
  }

  return Object.freeze({
    connect,
    has,
    run,
    look,
    /** The service's offer for a model: { sizes, batches, maxBatch, precision } or null. */
    offerOf: (op) => (offer?.ops?.[op] ?? null),
    /** Connected and how many of its engines are ready. */
    state: () => ({ connected: Boolean(offer && ws?.readyState === OPEN), progress: offer?.progress ?? null }),
    close() {
      closed = true;
      if (retryTimer) clearTimer(retryTimer);
      failAll('closed');
      ws?.close();
    },
  });
}
