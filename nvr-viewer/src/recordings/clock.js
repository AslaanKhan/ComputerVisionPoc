// Times of recordings are kept on the recorder's own clock (what its on-screen clock shows):
// Hikvision searches and plays back by local time, and its answers carry that local time
// even where they end in "Z". So no time zone is applied anywhere: a clock time is turned
// into "seconds" by reading its fields as if they were UTC, which keeps day arithmetic exact.

/** "YYYY-MM-DDTHH:MM:SS", the form the API takes and returns. */
export const CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
const DEVICE_STAMP_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const MIN_YEAR = 2000;
const MAX_YEAR = 2099;

const pad = (n, width = 2) => String(n).padStart(width, '0');

/**
 * @param {unknown} text  "YYYY-MM-DDTHH:MM:SS"
 * @returns {number|null} clock seconds, or null for anything else (including impossible dates)
 */
export function parseClock(text) {
  const m = CLOCK_RE.exec(String(text ?? ''));
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1).map(Number);
  if (year < MIN_YEAR || year > MAX_YEAR || hour > 23 || minute > 59 || second > 59) return null;
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const d = new Date(ms);
  if (d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null; // e.g. 31 June
  return ms / 1000;
}

/** @param {number} secs @returns {string} "YYYY-MM-DDTHH:MM:SS" */
export function formatClock(secs) {
  const d = new Date(secs * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    + `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** @param {number} secs @returns {string} "YYYYMMDDTHHMMSS", the form the ISUP gateway and RTSP playback take */
export const compactClock = (secs) => formatClock(secs).replace(/[-:]/g, '');

/**
 * A time from a Hikvision answer ("2026-12-21T10:15:00Z", "...+05:30", "....000Z"): its
 * clock fields, with the zone suffix ignored (see the note at the top).
 * @param {unknown} text @returns {number|null}
 */
export function parseDeviceStamp(text) {
  const m = DEVICE_STAMP_RE.exec(String(text ?? '').trim());
  return m ? parseClock(m[1]) : null;
}

/** For ISAPI searches: the clock time in the form the recorder expects. @param {number} secs */
export const deviceStamp = (secs) => `${formatClock(secs)}Z`;

const zoneFormats = new Map();
function zoneFormat(timeZone) {
  if (!zoneFormats.has(timeZone)) {
    zoneFormats.set(timeZone, new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }));
  }
  return zoneFormats.get(timeZone);
}

/**
 * A moment as clock seconds on a recorder's clock: the wall time in its IANA time zone (its site's), read
 * as UTC like every clock time. Without a zone, or with one this server does not know, this server's own
 * local clock is used, as elsewhere in the app (the recorder's clock in practice).
 * @param {number} ms  a moment (epoch milliseconds)
 * @param {string|null} [timeZone]
 * @returns {number}
 */
export function clockSecondsAt(ms, timeZone = null) {
  const d = new Date(ms);
  if (timeZone) {
    try {
      const parts = Object.fromEntries(zoneFormat(timeZone).formatToParts(d).map((p) => [p.type, p.value]));
      return Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour),
        Number(parts.minute), Number(parts.second)) / 1000 + (ms % 1000) / 1000;
    } catch {
      // an unknown time zone: this server's clock below
    }
  }
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()) / 1000;
}
