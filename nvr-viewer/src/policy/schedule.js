// Weekly schedules on grants (spec §8.2): {"tz":"Asia/Kolkata","windows":[{"days":[1,2,3,4,5],
// "from":"22:00","to":"06:00"}]}. Days are ISO weekdays (1 Monday … 7 Sunday). A window whose `to` is
// earlier than its `from` crosses midnight, and its day is the day it starts. `to` may be "24:00".
// Anything unreadable never matches: a schedule fails closed.
//
// `until` is the end of the current window, computed from the local wall clock. On a day when the zone
// changes its clocks, it can be off by the size of that change; long-lived connections re-check every
// 30 s anyway (§9.4).

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const MINUTES_PER_DAY = 1440;
const WEEKDAYS = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
const formatters = new Map();

/** @typedef {{ tz: string, windows: { days: number[], from: string, to: string }[] }} Schedule */

function formatterFor(tz) {
  if (!formatters.has(tz)) {
    formatters.set(tz, new Intl.DateTimeFormat('en-US', {
      timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }));
  }
  return formatters.get(tz);
}

function localClock(tz, now) {
  let parts;
  try {
    parts = formatterFor(tz).formatToParts(new Date(now));
  } catch {
    return null; // an unknown time zone
  }
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const day = WEEKDAYS[get('weekday')];
  const seconds = Number(get('hour')) * 3600 + Number(get('minute')) * 60 + Number(get('second'));
  return day && Number.isFinite(seconds) ? { day, seconds, ms: ((now % 1000) + 1000) % 1000 } : null;
}

function minutes(text, allowEndOfDay) {
  if (allowEndOfDay && text === '24:00') return MINUTES_PER_DAY;
  const m = typeof text === 'string' ? TIME_RE.exec(text) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

function readWindow(w) {
  if (!w || !Array.isArray(w.days) || w.days.length === 0) return null;
  if (!w.days.every((d) => Number.isInteger(d) && d >= 1 && d <= 7)) return null;
  const from = minutes(w.from, false);
  const to = minutes(w.to, true);
  if (from === null || to === null || from === to) return null;
  return { days: new Set(w.days), from, to };
}

// Seconds from now until the window ends, or null when the window is not open now.
function secondsLeft(win, clock) {
  const { day, seconds } = clock;
  const previousDay = day === 1 ? 7 : day - 1;
  const from = win.from * 60;
  const to = win.to * 60;
  if (win.from < win.to) return win.days.has(day) && seconds >= from && seconds < to ? to - seconds : null;
  if (win.days.has(day) && seconds >= from) return MINUTES_PER_DAY * 60 + to - seconds;
  if (win.days.has(previousDay) && seconds < to) return to - seconds;
  return null;
}

/**
 * @param {Schedule | null | undefined} schedule
 * @param {number} now  ms since the epoch
 * @returns {{ active: true, until: number } | { active: false }}
 */
export function scheduleState(schedule, now) {
  if (!schedule || typeof schedule.tz !== 'string' || !Array.isArray(schedule.windows)) return { active: false };
  const clock = localClock(schedule.tz, now);
  if (!clock) return { active: false };
  let best = null;
  for (const w of schedule.windows) {
    const win = readWindow(w);
    const left = win && secondsLeft(win, clock);
    if (left !== null && left !== undefined && (best === null || left > best)) best = left;
  }
  return best === null ? { active: false } : { active: true, until: now + best * 1000 - clock.ms };
}

const SECONDS_PER_DAY = MINUTES_PER_DAY * 60;

// Seconds from now until this window next opens (strictly later than now), within the coming week.
function secondsToStart(win, clock) {
  let best = null;
  for (let k = 0; k <= 7; k += 1) {
    const day = ((clock.day - 1 + k) % 7) + 1;
    const wait = k * SECONDS_PER_DAY + win.from * 60 - clock.seconds;
    if (win.days.has(day) && wait > 0 && (best === null || wait < best)) best = wait;
  }
  return best;
}

/**
 * When the next window of the schedule opens, strictly after `now` (ms), or null when it never will
 * (an unreadable schedule never matches, so it never starts either). Same wall-clock caveat as `until`.
 * @param {Schedule | null | undefined} schedule
 * @param {number} now
 * @returns {number|null}
 */
export function nextScheduleStart(schedule, now) {
  if (!schedule || typeof schedule.tz !== 'string' || !Array.isArray(schedule.windows)) return null;
  const clock = localClock(schedule.tz, now);
  if (!clock) return null;
  let best = null;
  for (const w of schedule.windows) {
    const win = readWindow(w);
    const wait = win && secondsToStart(win, clock);
    if (wait && (best === null || wait < best)) best = wait;
  }
  return best === null ? null : now + best * 1000 - clock.ms;
}
