// Writes what the lab finds (faces, people's sightings, names) to the local findings database on the
// lab server (/lab-findings/, tools/lab/). Only when that answers: on the real app there is no such
// database, and the lab quietly keeps everything in memory as before.
// Writes are queued and sent one at a time in bursts, never in the frame loop's way. Repeated
// updates of one sighting waiting in the queue are merged. After errors the writes are dropped
// with one note, not one per write.
const JSON_HEADERS = { 'Content-Type': 'application/json' };
const FLUSH_MS = 1500;
const PER_FLUSH = 25;
const MAX_QUEUE = 300;
const MAX_FAILURES = 3; // network or server errors in a row before writing is given up
const CHECK_TIMEOUT_MS = 4000;

const sightingKey = (b) => `${b.camera}|${b.trackId}|${b.firstAt}`;

/**
 * @param {{ fetchFn?: typeof fetch, base?: string, onNote?: (text: string) => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown, flushMs?: number, maxQueue?: number }} [options]
 */
export function createFindingsStore({
  fetchFn = (...a) => fetch(...a), base = '/lab-findings/', onNote = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms), flushMs = FLUSH_MS, maxQueue = MAX_QUEUE,
} = {}) {
  let state = 'unknown'; // unknown → on | off (no database) | stopped (gave up after errors)
  let queue = [];
  let flushing = null; // the send in progress
  let timerSet = false;
  let failures = 0;
  const counts = { sent: 0, dropped: 0, refused: 0 };
  const noted = new Set();

  const noteOnce = (key, text) => { if (!noted.has(key)) { noted.add(key); onNote(text); } };

  async function call(method, path, body) {
    const res = await fetchFn(`${base}${path}`, {
      method, headers: body === undefined ? undefined : JSON_HEADERS, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers?.get?.('content-type') ?? '';
    const json = type.includes('application/json') ? await res.json().catch(() => null) : null;
    if (res.ok && json?.success) return json.data;
    throw Object.assign(new Error(json?.error || `HTTP ${res.status}`), { status: res.status });
  }

  /** Whether the database is there (asked once). */
  async function check() {
    if (state !== 'unknown') return state === 'on';
    try {
      const timeout = new Promise((_, reject) => setTimer(() => reject(new Error('timeout')), CHECK_TIMEOUT_MS));
      await Promise.race([call('GET', 'stats'), timeout]);
      state = 'on';
    } catch {
      state = 'off';
      queue = [];
    }
    return state === 'on';
  }

  function schedule() {
    if (timerSet || flushing || !queue.length) return;
    timerSet = true;
    setTimer(() => { timerSet = false; flush(); }, flushMs);
  }

  function enqueue(item) {
    if (state === 'off' || state === 'stopped') return false;
    if (item.kind === 'sighting') {
      const key = sightingKey(item.body);
      const at = queue.findIndex((q) => q.kind === 'sighting' && sightingKey(q.body) === key);
      if (at >= 0) { queue = queue.map((q, i) => (i === at ? item : q)); return true; }
    }
    if (queue.length >= maxQueue) {
      const oldest = queue.findIndex((q) => q.kind === 'sighting');
      queue = queue.filter((_, i) => i !== (oldest >= 0 ? oldest : 0));
      counts.dropped += 1;
      noteOnce('full', 'The findings database is slow to answer; some sightings were not saved.');
    }
    queue = [...queue, item];
    schedule();
    return true;
  }

  async function sendFace({ body, group }) {
    const groupId = group.dbId();
    try {
      const data = await call('POST', 'faces', { ...body, groupId });
      if (!groupId || data.groupId !== groupId) group.bind(data.groupId);
    } catch (err) {
      if (err.status !== 404 || !groupId) throw err;
      // The group was forgotten in the database meanwhile: start it again there.
      const data = await call('POST', 'faces', { ...body, groupId: null });
      group.bind(data.groupId);
    }
  }

  async function send(item) {
    if (item.kind === 'face') return sendFace(item);
    if (item.kind === 'sighting') return call('POST', 'sightings', item.body);
    const id = item.group.dbId();
    if (!id) return null; // never saved, so nothing to name there
    return call('PUT', `groups/${encodeURIComponent(id)}`, item.name ? { name: item.name } : { personId: null });
  }

  function failed(item, err) {
    if (err.status >= 400 && err.status < 500) {
      counts.refused += 1;
      noteOnce(`refused-${item.kind}`, `The findings database refused a ${item.kind}: ${err.message}`);
      return;
    }
    failures += 1;
    if (failures < MAX_FAILURES) return;
    state = 'stopped';
    counts.dropped += queue.length;
    queue = [];
    noteOnce('stopped', `Saving findings stopped: the database did not answer (${err.message}). The lab carries on in memory.`);
  }

  async function drain() {
    for (let n = 0; n < PER_FLUSH && queue.length && state === 'on'; n += 1) {
      const [item, ...rest] = queue;
      queue = rest;
      try {
        await send(item);
        counts.sent += 1;
        failures = 0;
      } catch (err) {
        failed(item, err);
      }
    }
  }

  /** Sends up to PER_FLUSH queued writes, one at a time; a call while sending waits for that send. */
  function flush() {
    if (state === 'unknown') { schedule(); return Promise.resolve(); } // not yet known whether there is a database
    if (state !== 'on') return Promise.resolve();
    if (!flushing) {
      flushing = drain().finally(() => { flushing = null; schedule(); });
    }
    return flushing;
  }

  return Object.freeze({
    check,
    isOn: () => state === 'on',
    /** Every face group with names and samples (empty when there is no database). */
    async loadGroups() {
      if (!(await check())) return [];
      try {
        const data = await call('GET', 'groups');
        return Array.isArray(data) ? data : [];
      } catch (err) {
        noteOnce('load', `Could not load saved faces: ${err.message}`);
        return [];
      }
    },
    /** Every face group with names and samples, or null when the database did not answer (for refreshing). */
    async groupsNow() {
      if (state !== 'on') return null;
      try {
        const data = await call('GET', 'groups');
        return Array.isArray(data) ? data : null;
      } catch {
        return null;
      }
    },
    /** Group labels only (cheap), to show the database's own "Face N" names. */
    async labels() {
      if (state !== 'on') return [];
      try {
        const data = await call('GET', 'groups?embeddings=0');
        return Array.isArray(data) ? data.map((g) => ({ id: g.id, label: g.label, name: g.name })) : [];
      } catch {
        return [];
      }
    },
    /**
     * @param {object} body POST /faces fields except groupId
     * @param {{ dbId: () => string | null, bind: (dbId: string) => void }} group the face book group,
     *   asked for its database id when the face is sent (sends are in order, so a new group's first
     *   face has been answered before its second is sent)
     */
    addFace: (body, group) => enqueue({ kind: 'face', body, group }),
    addSighting: (body) => enqueue({ kind: 'sighting', body }),
    /** Names a group (empty: takes the name off). */
    rename: (group, name) => enqueue({ kind: 'rename', group, name: String(name).trim() }),
    stats: () => ({ state, queued: queue.length, ...counts }),
    /** Sends what is queued now (for tests, and before a page closes). */
    flush,
  });
}
