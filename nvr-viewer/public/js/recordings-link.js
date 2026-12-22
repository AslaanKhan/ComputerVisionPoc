/**
 * Links that open one moment of one camera's recordings, for bookmarks ("Copy link"):
 *   #/recordings?nvr=<recorder id>&cam=<n>&at=<YYYY-MM-DDTHH:MM:SS>
 * The time is on the recorder's own clock, as everywhere on the Recordings page. Pure: nothing
 * here reads or changes the page. A link carries ids and a time only: never a login, key or
 * token, and the page it opens stays behind the app's own login.
 * @typedef {{ nvrId: string, cameraNo: number, at: string }} RecordingsLink
 */
import { cleanBase } from './deep-link.js';

const NVR_ID_RE = /^[a-f0-9]{8}$/;
const CAMERA_NO_RE = /^[1-9]\d{0,2}$/;
const CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;

/** A real clock time "YYYY-MM-DDTHH:MM:SS" (no 31 June, no 25:00). @param {string} text */
function isClock(text) {
  const m = CLOCK_RE.exec(text);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const t = new Date(Date.UTC(y, mo - 1, d, h, mi, s));
  return y >= 2000 && y <= 2099 && h < 24 && mi < 60 && s < 60 && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/**
 * Reads a recordings link from a location hash; null when it is not one or anything is malformed.
 * @param {unknown} hash @returns {RecordingsLink|null}
 */
export function parseRecordingsLink(hash) {
  const [path, query = ''] = String(hash ?? '').replace(/^#\/?/, '').split('?');
  if (path.toLowerCase().replace(/\/$/, '') !== 'recordings' || !query) return null;
  const params = new URLSearchParams(query);
  const nvr = params.get('nvr') ?? '';
  const cam = params.get('cam') ?? '';
  const at = params.get('at') ?? '';
  if (!NVR_ID_RE.test(nvr) || !CAMERA_NO_RE.test(cam) || !isClock(at)) return null;
  return { nvrId: nvr, cameraNo: Number(cam), at };
}

/** @param {RecordingsLink} link @returns {string} the hash, or '' when the link is not valid */
export function recordingsLinkHash(link) {
  const params = new URLSearchParams({ nvr: String(link?.nvrId ?? ''), cam: String(link?.cameraNo ?? ''), at: String(link?.at ?? '') });
  const hash = `#/recordings?${params.toString().replace(/%3A/gi, ':')}`;
  return parseRecordingsLink(hash) ? hash : '';
}

/**
 * The full link to copy: the app's address (no login, query or hash) plus the recordings link.
 * @param {string} base  usually location.href @param {RecordingsLink} link @returns {string}
 */
export function recordingsShareUrl(base, link) {
  const root = cleanBase(base);
  const hash = recordingsLinkHash(link);
  return root && hash ? `${root}${hash}` : '';
}
