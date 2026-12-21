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
