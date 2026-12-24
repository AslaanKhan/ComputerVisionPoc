// Checks what the browser asks of the recordings routes.
import { parseClock } from './clock.js';

export const MAX_CAMERA_NO = 256;
/** "All cameras" is a list of camera numbers; each is one search on the recorder. */
export const MAX_CAMERAS_PER_SEARCH = 64;
/** A search covers at most a day. */
export const MAX_SEARCH_SECS = 24 * 3600;
/** A play session asks the recorder for this much; the page starts a new one to go further. */
export const PLAYBACK_WINDOW_SECS = 3 * 3600;

const isCameraNo = (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CAMERA_NO;

/**
 * @param {unknown} raw  "5" or "1,2,3"
 * @returns {{ value?: number[], error?: string }}
 */
export function parseCameraList(raw) {
  const parts = String(raw ?? '').split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return { error: 'Choose a camera.' };
  if (!parts.every((p) => /^\d{1,3}$/.test(p))) return { error: 'camera must be a camera number, or several separated by commas.' };
  const numbers = [...new Set(parts.map(Number))];
  if (!numbers.every(isCameraNo)) return { error: `Camera numbers go from 1 to ${MAX_CAMERA_NO}.` };
  if (numbers.length > MAX_CAMERAS_PER_SEARCH) return { error: `Search at most ${MAX_CAMERAS_PER_SEARCH} cameras at a time.` };
  return { value: numbers };
}

/**
 * GET /recordings?camera=&from=&to= (times "YYYY-MM-DDTHH:MM:SS" on the recorder's clock).
 * @param {URLSearchParams} params
 * @returns {{ value?: { cameraNos: number[], from: number, to: number }, error?: string }}
 */
export function validateSearchQuery(params) {
  const cameras = parseCameraList(params.get('camera'));
  if (cameras.error) return { error: cameras.error };
  const from = parseClock(params.get('from'));
  const to = parseClock(params.get('to'));
  if (from === null || to === null) return { error: 'from and to must be times like 2026-12-21T00:00:00.' };
  if (to <= from) return { error: 'to must be after from.' };
  if (to - from > MAX_SEARCH_SECS) return { error: 'Search one day at a time.' };
  return { value: Object.freeze({ cameraNos: cameras.value, from, to }) };
}

/**
 * GET /recordings/video?camera=&from=[&as=h264]: one camera's recording from a moment on (src/kept);
 * as=h264: converted, for a browser that cannot play the camera's own video.
 * @param {URLSearchParams} params
 * @returns {{ value?: { cameraNo: number, from: number, to: number, isConverted: boolean }, error?: string }}
 */
export function validateVideoQuery(params) {
  const raw = String(params.get('camera') ?? '').trim();
  const cameraNo = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!isCameraNo(cameraNo)) return { error: `Choose one camera (1 to ${MAX_CAMERA_NO}).` };
  const from = parseClock(params.get('from'));
  if (from === null) return { error: 'from must be a time like 2026-12-21T10:15:00.' };
  return { value: Object.freeze({ cameraNo, from, to: from + PLAYBACK_WINDOW_SECS, isConverted: params.get('as') === 'h264' }) };
}

/**
 * POST /playback body: { camera, start[, quality] }. The session plays PLAYBACK_WINDOW_SECS from
 * start. quality "sub" asks for the sub stream's recording where the recorder kept one.
 * @param {unknown} body
 * @returns {{ value?: { cameraNo: number, start: number, end: number, quality: 'main'|'sub' }, error?: string }}
 */
export function validatePlaybackRequest(body) {
  const cameraNo = Number(body?.camera);
  if (!isCameraNo(cameraNo) || typeof body?.camera === 'boolean') return { error: 'Choose a camera.' };
  const start = parseClock(body?.start);
  if (start === null) return { error: 'start must be a time like 2026-12-21T10:15:00.' };
  const quality = body?.quality ?? 'main';
  if (quality !== 'main' && quality !== 'sub') return { error: 'quality must be main or sub.' };
  return { value: Object.freeze({ cameraNo, start, end: start + PLAYBACK_WINDOW_SECS, quality }) };
}

/** Speeds a play session can take (CP Plus: what the recorder's own client offers). */
export const CONTROL_RATES = Object.freeze([0.125, 0.25, 0.5, 1, 2, 4, 8]);

/**
 * POST /playback/<stream>/control body: { speed?, paused? } (at least one).
 * @param {unknown} body
 * @returns {{ value?: { rate?: number, paused?: boolean }, error?: string }}
 */
export function validatePlaybackControl(body) {
  const value = {};
  if (body?.speed !== undefined) {
    const rate = Number(body.speed);
    if (typeof body.speed === 'boolean' || !CONTROL_RATES.includes(rate)) return { error: 'speed must be 1/8, 1/4, 1/2, 1, 2, 4 or 8.' };
    value.rate = rate;
  }
  if (body?.paused !== undefined) {
    if (typeof body.paused !== 'boolean') return { error: 'paused must be true or false.' };
    value.paused = body.paused;
  }
  if (!Object.keys(value).length) return { error: 'Give a speed or paused.' };
  return { value: Object.freeze(value) };
}

const MONTH_RE = /^(\d{4})-(\d{2})$/;
/** The oldest month the calendar asks about. */
export const MIN_CALENDAR_YEAR = 2000;

/**
 * GET /recordings/calendar?camera=<n>&month=YYYY-MM. A month after the current one (on this
 * computer's clock, a day ahead to allow for a recorder in a later time zone) is refused.
 * @param {URLSearchParams} params @param {Date} [now]
 * @returns {{ value?: { cameraNo: number, year: number, month: number }, error?: string }}
 */
export function validateCalendarQuery(params, now = new Date()) {
  const raw = String(params.get('camera') ?? '').trim();
  const cameraNo = /^\d{1,3}$/.test(raw) ? Number(raw) : NaN;
  if (!isCameraNo(cameraNo)) return { error: `Choose one camera (1 to ${MAX_CAMERA_NO}).` };
  const m = MONTH_RE.exec(String(params.get('month') ?? '').trim());
  if (!m) return { error: 'month must look like 2026-12.' };
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (month < 1 || month > 12 || year < MIN_CALENDAR_YEAR) return { error: 'month must look like 2026-12.' };
  const ahead = new Date(now.getTime() + 24 * 3600_000);
  if (year * 12 + month > ahead.getFullYear() * 12 + ahead.getMonth() + 1) return { error: 'That month has not started yet.' };
  return { value: Object.freeze({ cameraNo, year, month }) };
}
