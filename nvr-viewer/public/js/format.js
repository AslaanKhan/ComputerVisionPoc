/** Display formatting shared by the UI. All functions are pure. */

const DRIFT_OK_SECONDS = 2;

/** @param {number|null} w @param {number|null} h @returns {string} e.g. "2560×1440 (3.7 MP)" */
export function resolution(w, h) {
  if (!w || !h) return '';
  const mp = (w * h) / 1e6;
  return `${w}×${h} (${mp >= 1 ? mp.toFixed(1) : mp.toFixed(2)} MP)`;
}

/** @param {number|null} kbps @returns {string} */
export function bitrate(kbps) {
  if (!kbps) return '';
  return kbps >= 1000 ? `${(kbps / 1000).toFixed(kbps >= 10000 ? 0 : 1)} Mbps` : `${kbps} kbps`;
}

/** Compact one-line stream summary for tiles. @param {{ width: number|null, height: number|null, codec: string, fps: number|null }} s */
export function streamSummary(s) {
  const size = s.width && s.height ? `${s.width}×${s.height}` : '';
  return [size, s.codec, s.fps ? `${s.fps} fps` : ''].filter(Boolean).join('  ');
}

/** Decimal units, as printed on disk labels. @param {number|null} n @returns {string} */
export function bytes(n) {
  if (n === null || n === undefined) return 'unknown';
  if (n >= 1e12) return `${(n / 1e12).toFixed(1)} TB`;
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e11 ? 0 : 1)} GB`;
  // A short saved clip is under a megabyte: "450 KB", not "0 MB".
  if (n > 0 && n < 999_500) return `${Math.max(1, Math.round(n / 1e3))} KB`;
  return `${Math.round(n / 1e6)} MB`;
}

/** @param {number} seconds @returns {string} e.g. "45 s", "3 min", "2 h 5 min" */
function span(seconds) {
  if (seconds < 90) return `${seconds} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} min`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * How far the NVR clock is from this PC's clock.
 * @param {number|null} nvrEpochMs  NVR time when it answered
 * @param {number} pcEpochMs        this PC's time at the same moment
 * @returns {{ text: string, ok: boolean }}
 */
export function clockDrift(nvrEpochMs, pcEpochMs) {
  if (nvrEpochMs === null || nvrEpochMs === undefined) return { text: 'Unknown', ok: true };
  const seconds = Math.round((nvrEpochMs - pcEpochMs) / 1000);
  if (Math.abs(seconds) <= DRIFT_OK_SECONDS) return { text: 'Matches this computer', ok: true };
  return { text: `${span(Math.abs(seconds))} ${seconds > 0 ? 'ahead of' : 'behind'} this computer`, ok: false };
}

/** @param {number|Date} t @returns {string} HH:MM:SS in the PC's locale */
export function timeOfDay(t) {
  return new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/** The NVR's own wall-clock text, without converting to this PC's zone. "2026-12-18T18:20:05+05:30" -> "18 Dec 2026, 18:20:05" */
export function nvrLocalTime(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}:\d{2}:\d{2})/.exec(iso ?? '');
  if (!m) return iso || 'Unknown';
  const month = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m[2]) - 1];
  return `${Number(m[3])} ${month} ${m[1]}, ${m[4]}`;
}

/** @param {boolean|null} online @returns {'online'|'offline'|'unknown'} */
export const onlineState = (online) => (online === null || online === undefined ? 'unknown' : online ? 'online' : 'offline');

/** @param {number} n @returns {string} "01" */
export const pad2 = (n) => String(n).padStart(2, '0');
