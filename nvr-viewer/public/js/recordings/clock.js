// Times of recordings, on the recorder's own clock (see src/recordings/clock.js): a clock
// time "YYYY-MM-DDTHH:MM:SS" becomes seconds by reading its fields as UTC, so day arithmetic
// is exact and no time zone is ever applied.

export const DAY_SECS = 86400;
const CLOCK_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const pad = (n) => String(n).padStart(2, '0');

/** @param {string} text "YYYY-MM-DDTHH:MM:SS" @returns {number|null} */
export function parseClock(text) {
  const m = CLOCK_RE.exec(String(text ?? ''));
  if (!m) return null;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number);
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  return Number.isFinite(ms) ? ms / 1000 : null;
}

/** @param {number} secs @returns {string} "YYYY-MM-DDTHH:MM:SS" */
export function formatClock(secs) {
  const d = new Date(secs * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`
    + `T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** @param {number} secs @returns {string} "10:15:32" */
export const timeOfDay = (secs) => formatClock(secs).slice(11);

/** @param {number} secs @returns {string} "YYYY-MM-DD" */
export const dateOf = (secs) => formatClock(secs).slice(0, 10);

/**
 * The first second of a day ("YYYY-MM-DD"), or null.
 * @param {string} date @returns {number|null}
 */
export function dayStart(date) {
  if (!DATE_RE.test(String(date ?? ''))) return null;
  return parseClock(`${date}T00:00:00`);
}

/**
 * A time of a day as clock seconds, or null.
 * @param {string} date "YYYY-MM-DD" @param {string} time "HH:MM" or "HH:MM:SS" @returns {number|null}
 */
export function timeOn(date, time) {
  const text = String(time ?? '');
  return dayStart(date) === null ? null : parseClock(`${date}T${text.length === 5 ? `${text}:00` : text}`);
}

/** Today's date on this computer's clock, "YYYY-MM-DD" (the recorder's day, in practice). */
export function today(now = new Date()) {
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

/** The current time of day on this computer's clock, as clock seconds of `date`. */
export function nowOn(date, now = new Date()) {
  const start = dayStart(date);
  return start === null ? null : start + now.getHours() * 3600 + now.getMinutes() * 60 + now.getSeconds();
}

/** "Mon 21 Dec 2026" for a date, in the browser's language. @param {string} date */
export function longDate(date) {
  const start = dayStart(date);
  if (start === null) return '';
  return new Date(start * 1000).toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC',
  });
}
