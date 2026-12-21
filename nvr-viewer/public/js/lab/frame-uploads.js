// The "keep every frame of each person" test, worker side: each person's crop on every analysed
// frame is encoded as a small JPEG and sent to the lab server in batches, with the marks of the frames
// the lab picked. Never in the way of the lab: when the encoder or the server falls behind, crops are
// dropped (and counted), not queued without end. The server ends the session after its time (or
// when asked); this side then stops sending.

const BATCH_MS = 1000; // a batch is sent about this often…
const BATCH_MAX = 100; // …or when this many crops wait
const MAX_WAITING = 400; // crops encoded and not sent yet; past this new crops are dropped
const MAX_ENCODING = 12; // crops being encoded at once; past this new crops are dropped
const MAX_BATCH_BYTES = 4 * 1024 * 1024; // base64 text a batch carries at most (the server takes 6 MB)
const MAX_FAILURES = 3;
const QUALITY = 0.8;

/**
 * @param {{ fetchFn?: typeof fetch, encode?: (bitmap: ImageBitmap) => Promise<Uint8Array>,
 *   onStatus?: (status: object) => void, setTimer?: (fn: () => void, ms: number) => unknown }} [options]
 *   encode: a JPEG of the bitmap (closes nothing: the caller closes it)
 */
export function createFrameUploads({
  fetchFn = (...a) => fetch(...a), encode = jpegBytes, onStatus = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms),
} = {}) {
  let session = null; // { id, base }
  let waiting = [];
  let picks = [];
  let encoding = 0;
  let sending = null;
  let timer = false;
  let failures = 0;
  let counts = { saved: 0, dropped: 0, bytes: 0, ended: null };

  const report = () => onStatus({ session: session?.id ?? null, ...counts, waiting: waiting.length });

  function start(id, base) {
    session = { id, base };
    waiting = [];
    picks = [];
    failures = 0;
    counts = { saved: 0, dropped: 0, bytes: 0, ended: null };
    report();
  }

  function end(why) {
    if (!session) return;
    counts = { ...counts, ended: why, dropped: counts.dropped + waiting.length };
    waiting = [];
    picks = [];
    session = null;
    report();
  }

  /** Switched off on the page: sends what waits (after the batch on its way), then ends. */
  async function finish(why) {
    if (!session) return;
    const mine = session;
    const pending = waiting;
    const lastPicks = picks;
    waiting = [];
    picks = [];
    session = null;
    counts = { ...counts, ended: why };
    await sending;
    let rest = pending;
    let marks = lastPicks;
    while (rest.length || marks.length) {
      const crops = takeBatch(rest);
      rest = rest.slice(crops.length);
      const r = await post(mine, crops, marks).catch(() => ({ ok: false }));
      marks = [];
      if (!r.ok) { counts = { ...counts, dropped: counts.dropped + crops.length + rest.length }; break; }
      counts = saved(counts, crops);
    }
    report();
  }

  /** One crop to keep (the bitmap is closed here, whatever happens). */
  async function add(bitmap, meta) {
    if (!session || encoding >= MAX_ENCODING || waiting.length >= MAX_WAITING) {
      bitmap.close();
      if (session) counts = { ...counts, dropped: counts.dropped + 1 };
      return;
    }
    const mine = session;
    encoding += 1;
    try {
      const bytes = await encode(bitmap);
      if (session !== mine) return;
      waiting.push({ ...meta, jpeg: toBase64(bytes), bytes: bytes.length });
      schedule();
    } catch {
      counts = { ...counts, dropped: counts.dropped + 1 };
    } finally {
      encoding -= 1;
      bitmap.close();
    }
  }

  function pick(mark) {
    if (!session) return;
    picks.push(mark);
    schedule();
  }

  function schedule() {
    if (waiting.length >= BATCH_MAX) { send(); return; }
    if (timer) return;
    timer = true;
    setTimer(() => { timer = false; send(); }, BATCH_MS);
  }

  async function post(mine, crops, marks) {
    const res = await fetchFn(`${mine.base}frames/sessions/${mine.id}/crops`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ crops: crops.map(({ bytes, ...c }) => c), picks: marks }),
    });
    const json = await res.json().catch(() => null);
    return { ok: res.ok && json?.success, status: res.status, data: json?.data, error: json?.error };
  }

  /** Sends what waits, one batch at a time. */
  function send() {
    if (sending || !session || (!waiting.length && !picks.length)) return sending;
    const mine = session;
    const crops = takeBatch(waiting);
    const marks = picks;
    waiting = waiting.slice(crops.length);
    picks = [];
    sending = post(mine, crops, marks).then((r) => {
      if (r.ok) counts = saved(counts, crops); // counted even when the session was switched off meanwhile
      if (session !== mine) return;
      if (r.ok) {
        failures = 0;
        if (r.data?.ended) end(r.data.ended);
      } else if (r.status === 409 || r.status === 404) {
        end(r.status === 409 ? 'time' : 'gone');
      } else {
        throw new Error(r.error || `HTTP ${r.status}`);
      }
    }).catch(() => {
      if (session !== mine) return;
      counts = { ...counts, dropped: counts.dropped + crops.length };
      failures += 1;
      if (failures >= MAX_FAILURES) end('server');
    }).finally(() => {
      sending = null;
      report();
      if (waiting.length || picks.length) schedule();
    });
    return sending;
  }

  return Object.freeze({ start, end, finish, add, pick, flush: send, active: () => Boolean(session), status: () => ({ ...counts, waiting: waiting.length }) });
}

const saved = (counts, crops) => ({ ...counts, saved: counts.saved + crops.length, bytes: counts.bytes + crops.reduce((n, c) => n + c.bytes, 0) });

/** The first crops of a list that make one batch: at most BATCH_MAX of them and MAX_BATCH_BYTES of text (at least one). */
function takeBatch(list) {
  let size = 0;
  let n = 0;
  while (n < Math.min(list.length, BATCH_MAX) && (n === 0 || size + list[n].jpeg.length <= MAX_BATCH_BYTES)) size += list[n++].jpeg.length;
  return list.slice(0, n);
}

async function jpegBytes(bitmap) {
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: QUALITY });
  return new Uint8Array(await blob.arrayBuffer());
}

/** Bytes as base64 (in pieces: one call per byte would be slow). */
export function toBase64(bytes) {
  let text = '';
  for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(text);
}
