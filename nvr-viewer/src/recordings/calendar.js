// Month calendar of recordings: which days of a month one camera has recordings on. Each brand
// gives a fast way (one question for the whole month) and a fallback (one small search a day).
// Answers are kept: a past month for hours (its days only disappear as the disk overwrites
// them), the current month for a couple of minutes, and each day the fallback searched for
// hours once it is over (today for minutes).
import { IsapiError } from '../isapi/client.js';

export const PAST_MONTH_KEEP_MS = 6 * 3600_000;
export const CURRENT_MONTH_KEEP_MS = 2 * 60_000;
/** After a recorder refused the fast way, it is not asked again for this long. */
export const FAST_REFUSED_KEEP_MS = 30 * 60_000;
const MAX_ENTRIES = 2000;
const DAY_SECS = 86400;
const pad = (n) => String(n).padStart(2, '0');

/** "YYYY-MM" @param {number} year @param {number} month */
export const monthText = (year, month) => `${year}-${pad(month)}`;

/** Today on this computer's clock as { year, month, day } (the recorder's day, in practice). */
export const localToday = (date = new Date()) => ({ year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate() });

/** Days in a month. */
const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The first clock second (fields read as UTC, see clock.js) of a day. */
const dayStartSecs = (year, month, day) => Date.UTC(year, month - 1, day) / 1000;

/**
 * @typedef {{ fast: (q: { cameraNo: number, year: number, month: number, signal?: AbortSignal }) => Promise<number[]|null>,
 *   dayHas: (q: { cameraNo: number, from: number, to: number, signal?: AbortSignal }) => Promise<boolean> }} CalendarSource
 * @typedef {{ days: number[], source: 'fast'|'fallback', cached: boolean }} CalendarAnswer
 */

/** A bounded map that forgets its oldest entries first. */
function boundedSet(map, key, value) {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_ENTRIES) map.delete(map.keys().next().value);
}

/** One shared piece of work that is cancelled only once every caller waiting on it has gone. */
function sharedWork(run) {
  const controller = new AbortController();
  let waiting = 0;
  const promise = run(controller.signal);
  promise.catch(() => {});
  return {
    promise,
    get abandoned() { return controller.signal.aborted; },
    join(signal) {
      waiting += 1;
      const leave = () => { waiting -= 1; if (waiting === 0) controller.abort(); };
      if (signal?.aborted) { leave(); return Promise.reject(new IsapiError('CANCELLED')); }
      signal?.addEventListener('abort', leave, { once: true });
      return promise.finally(() => signal?.removeEventListener('abort', leave));
    },
  };
}

/**
 * @param {{ now?: () => number, today?: () => { year: number, month: number, day: number } }} [options]
 */
export function createRecordingCalendar({ now = Date.now, today = () => localToday() } = {}) {
  const months = new Map(); // "recorder:camera:YYYY-MM" -> { at, keepMs, days, source }
  const dayAnswers = new Map(); // "recorder:camera:YYYY-MM-DD" -> { at, keepMs, has }
  const fastRefused = new Map(); // recorder -> when it refused the fast way
  const running = new Map(); // month key -> sharedWork

  const fresh = (entry) => entry && now() - entry.at < entry.keepMs;

  /** How long an answer about a month (or one of its days) is kept. */
  function keepFor(year, month) {
    const t = today();
    return year * 12 + month < t.year * 12 + t.month ? PAST_MONTH_KEEP_MS : CURRENT_MONTH_KEEP_MS;
  }

  /** The days of a month the fallback looks at: none after today. */
  function daysToSearch(year, month) {
    const t = today();
    const current = year * 12 + month;
    const thisMonth = t.year * 12 + t.month;
    if (current > thisMonth) return 0;
    return current === thisMonth ? Math.min(t.day, daysIn(year, month)) : daysIn(year, month);
  }

  async function fallback(recorder, source, { cameraNo, year, month }, signal) {
    const days = [];
    const last = daysToSearch(year, month);
    const t = today();
    for (let day = 1; day <= last; day += 1) {
      if (signal.aborted) throw new IsapiError('CANCELLED');
      const key = `${recorder}:${cameraNo}:${monthText(year, month)}-${pad(day)}`;
      const known = dayAnswers.get(key);
      let has = fresh(known) ? known.has : null;
      if (has === null) {
        const from = dayStartSecs(year, month, day);
        has = await source.dayHas({ cameraNo, from, to: from + DAY_SECS - 1, signal });
        const isToday = year === t.year && month === t.month && day === t.day;
        // A day that is over keeps its answer as a past month does; today's may still change.
        boundedSet(dayAnswers, key, { at: now(), keepMs: isToday ? CURRENT_MONTH_KEEP_MS : PAST_MONTH_KEEP_MS, has });
      }
      if (has) days.push(day);
    }
    return days;
  }

  async function work(recorder, connect, query, signal) {
    const source = await connect();
    const refusedAt = fastRefused.get(recorder);
    if (refusedAt === undefined || now() - refusedAt >= FAST_REFUSED_KEEP_MS) {
      const days = await source.fast({ ...query, signal });
      if (days) {
        fastRefused.delete(recorder);
        return { days, source: 'fast' };
      }
      fastRefused.set(recorder, now());
    }
    return { days: await fallback(recorder, source, query, signal), source: 'fallback' };
  }

  return Object.freeze({
    /**
     * Which days of a month a camera has recordings on.
     * @param {{ recorder: string, cameraNo: number, year: number, month: number, signal?: AbortSignal }} query
     *   recorder: a key that changes when the recorder's settings change (id and version)
     * @param {() => Promise<CalendarSource>} connect  opens the recorder only when needed
     * @returns {Promise<CalendarAnswer>}
     */
    async month({ recorder, cameraNo, year, month, signal }, connect) {
      const key = `${recorder}:${cameraNo}:${monthText(year, month)}`;
      const kept = months.get(key);
      if (fresh(kept)) return { days: [...kept.days], source: kept.source, cached: true };
      let shared = running.get(key);
      if (!shared || shared.abandoned) {
        shared = sharedWork((own) => work(recorder, connect, { cameraNo, year, month }, own));
        running.set(key, shared);
        shared.promise.then((answer) => {
          boundedSet(months, key, { at: now(), keepMs: keepFor(year, month), ...answer });
        }, () => {}).finally(() => { if (running.get(key) === shared) running.delete(key); });
      }
      const answer = await shared.join(signal);
      return { days: [...answer.days], source: answer.source, cached: false };
    },
    /** Forgets everything about a recorder (removed or changed). @param {string} prefix  its id */
    forget(prefix) {
      for (const map of [months, dayAnswers, fastRefused]) {
        for (const key of [...map.keys()]) if (key === prefix || key.startsWith(`${prefix}:`)) map.delete(key);
      }
    },
  });
}
