/**
 * Whether this page is served by the local lab server (tools/lab/dev-server.js), which adds the
 * AI lab. The deployed app has no lab: there the AI Lab entry is hidden entirely.
 * The lab server answers /lab-findings/stats (at the site root, not under the app's path) with its
 * { success, data, error } envelope; any other server answers 404, a page, or nothing.
 */

export const LAB_STATS_URL = '/lab-findings/stats';
export const LAB_WATCH_URL = '/lab-watch/status';
const TIMELINE_URL = '/lab-findings/timeline';
/** The findings database lists at most this many items per request (MAX_TIMELINE on the server). */
export const TIMELINE_PAGE = 500;
const TIMEOUT_MS = 5000;
/** The lab server's answer when it runs but its findings database could not open. */
const DB_UNAVAILABLE = 503;

/**
 * Reads the lab server's answer to /lab-findings/stats.
 * @param {number} status  HTTP status
 * @param {unknown} body   parsed JSON, or null when the answer was not JSON
 * @returns {{ present: boolean, stats: object|null }}
 *   present: the lab server is there; stats: its findings counts (null when its database is not open)
 */
export function labPresenceFrom(status, body) {
  const envelope = body && typeof body === 'object' && typeof body.success === 'boolean';
  if (!envelope) return { present: false, stats: null };
  const data = body.data;
  if (body.success && status === 200 && data && typeof data === 'object' && Number.isFinite(data.faces)) {
    return { present: true, stats: data };
  }
  return { present: status === DB_UNAVAILABLE && !body.success, stats: null };
}

/** Fetches JSON with a time limit. @returns {Promise<{ status: number, body: unknown }>} */
async function getJson(url, fetchFn) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetchFn(url, { cache: 'no-store', signal: controller.signal });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Asks the server once whether the lab is there.
 * @param {typeof fetch} [fetchFn]
 * @returns {Promise<{ present: boolean, stats: object|null }>}
 */
export async function detectLab(fetchFn = fetch) {
  try {
    const { status, body } = await getJson(LAB_STATS_URL, fetchFn);
    return labPresenceFrom(status, body);
  } catch {
    return { present: false, stats: null };
  }
}

/** @param {number} now @returns {number} midnight of that day, local time */
export function startOfDay(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * Today's findings in plain counts, from timeline items (newest first).
 * @param {{ kind: string, label?: string|null, camera?: string }[]} items
 * @param {boolean} more  the timeline had more items than were read
 * @returns {{ people: number, faces: number, other: number, cameras: number, more: boolean }}
 */
export function todayCounts(items, more = false) {
  const list = Array.isArray(items) ? items : [];
  const people = list.filter((i) => i.kind === 'sighting' && i.label === 'person').length;
  const faces = list.filter((i) => i.kind === 'face').length;
  const other = list.filter((i) => i.kind === 'sighting' && i.label !== 'person').length;
  const cameras = new Set(list.map((i) => i.camera).filter(Boolean)).size;
  return { people, faces, other, cameras, more: Boolean(more) };
}

const RECORDING_WORDS = Object.freeze({
  recording: 'Recording', starting: 'Starting to record', waiting: 'Reconnecting', stopped: 'Not recording', off: 'Not recording',
});
const LAB_WORDS = Object.freeze({
  running: 'lab running', starting: 'lab starting', 'no-runner': 'lab not running', 'no-video': 'lab gets no video', error: 'lab failed', off: '',
});
const BAD = new Set(['error', 'no-video', 'stopped']);
const SETTLING = new Set(['starting', 'waiting', 'no-runner']);

/**
 * The watched cameras, in plain words, from /lab-watch/status.
 * @param {unknown} status
 * @returns {{ name: string, label: string, tone: 'online'|'warn'|'offline' }[]}
 */
export function watchRows(status) {
  const cameras = Array.isArray(status?.cameras) ? status.cameras : [];
  return cameras.map((c) => {
    const recording = c.recording ? String(c.recording.state ?? 'off') : 'off';
    const lab = c.lab ? String(c.lab.state ?? 'off') : 'off';
    const states = [recording, lab];
    const idle = recording === 'off' && lab === 'off';
    const tone = states.some((s) => BAD.has(s)) ? 'offline' : idle || states.some((s) => SETTLING.has(s)) ? 'warn' : 'online';
    const label = [RECORDING_WORDS[recording] ?? recording, LAB_WORDS[lab] ?? lab].filter(Boolean).join(' · ');
    return { name: String(c.name || c.camera || 'Camera'), label, tone };
  });
}

/** Today's findings from the lab server. @param {typeof fetch} [fetchFn] */
export async function loadToday(fetchFn = fetch, now = Date.now()) {
  const { status, body } = await getJson(`${TIMELINE_URL}?from=${startOfDay(now)}&limit=${TIMELINE_PAGE}`, fetchFn);
  if (status !== 200 || !body?.success) throw new Error(body?.error || 'The lab did not answer');
  return todayCounts(body.data?.items, body.data?.nextOffset !== null && body.data?.nextOffset !== undefined);
}

/** What is being watched and recorded unattended. @param {typeof fetch} [fetchFn] */
export async function loadWatch(fetchFn = fetch) {
  const { status, body } = await getJson(LAB_WATCH_URL, fetchFn);
  if (status !== 200 || !body?.success) throw new Error(body?.error || 'The lab did not answer');
  return { rows: watchRows(body.data), disk: body.data?.disk ?? null };
}
