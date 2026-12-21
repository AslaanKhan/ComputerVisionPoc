/**
 * Plain-language helpers for the "Status & help" drawer. Pure functions, no DOM,
 * so they can be tested in Node. Turns technical log lines into short sentences
 * a shop owner can read, and recorder health results into one summary line.
 */

/** How many problems the everyday view lists. */
export const MAX_PROBLEMS = 5;
/** Problems older than this are not "recent". */
export const PROBLEM_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_SENTENCE = 140;

/**
 * Known technical messages and what they mean for the person watching the cameras.
 * Order matters: the first match wins.
 * @type {ReadonlyArray<{ test: RegExp, text: string }>}
 */
const RULES = Object.freeze([
  { test: /auto connect from .*unknown device/i, text: 'A recorder at another site tried to connect, but it has not been added to this app yet.' },
  { test: /auto connect listener error/i, text: 'The app could not listen for recorders at other sites. They cannot connect until the app is restarted.' },
  { test: /auto connect from .*failed/i, text: 'A recorder at another site tried to connect, but the connection did not work.' },
  { test: /registered and logged in/i, text: 'The recorder at another site connected.' },
  { test: /keepalive failed|timed? ?out|etimedout|did not answer/i, text: 'A recorder stopped answering for a while.' },
  { test: /econnrefused|econnreset|ehostunreach|enetunreach|unreachable|socket hang up/i, text: 'A recorder could not be reached on the network.' },
  { test: /auth_failed|unauthori[sz]ed|\b401\b|wrong password|rejected the user name/i, text: 'A recorder rejected the user name or password.' },
  { test: /go2rtc is not installed|go2rtc could not run|go2rtc did not start/i, text: 'Live video is not available, so cameras show pictures instead.' },
  { test: /could not register stream/i, text: 'Live video for one camera could not be prepared. Its picture still works.' },
  { test: /\[go2rtc\]/i, text: 'Live video had a short problem.' },
  { test: /failed to start/i, text: 'The app had trouble starting. Restart it; if this keeps happening, ask your installer.' },
  { test: /^(GET|POST|PUT|DELETE|PATCH) \S+ failed/i, text: 'Something went wrong inside the app. If it keeps happening, ask your installer.' },
]);

/**
 * Removes what a non-technical reader cannot use: stack traces, error codes,
 * URLs, addresses with ports and bracketed tags.
 * @param {string} message
 * @returns {string}
 */
export function stripTechnical(message) {
  const firstLine = String(message ?? '').split('\n')[0];
  const cleaned = firstLine
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\b[a-z]+:\/\/\S+/gi, ' ')
    .replace(/\b\d{1,3}(\.\d{1,3}){3}(:\d+)?\b/g, 'the network')
    .replace(/\b(E[A-Z]{3,}|[A-Z]+_[A-Z_]+)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/\s+([.,:;])/g, '$1')
    .trim();
  if (!cleaned) return 'Something went wrong.';
  return cleaned.length > MAX_SENTENCE ? `${cleaned.slice(0, MAX_SENTENCE - 1).trimEnd()}…` : cleaned;
}

/**
 * One short plain sentence for a log message.
 * @param {string} message
 * @returns {string}
 */
export function plainSentence(message) {
  const rule = RULES.find((r) => r.test.test(String(message ?? '')));
  return rule ? rule.text : stripTechnical(message);
}

/**
 * @typedef {{ ts: number, level: 'INFO'|'WARN'|'ERROR', message: string }} LogEntry
 * @typedef {{ text: string, ts: number, count: number, serious: boolean }} Problem
 */

/**
 * Recent warnings and errors as at most MAX_PROBLEMS plain sentences, newest first.
 * The same sentence is listed once, with how many times it happened.
 * @param {LogEntry[]} entries any order
 * @param {number} [now]
 * @returns {Problem[]}
 */
export function recentProblems(entries, now = Date.now()) {
  const since = now - PROBLEM_WINDOW_MS;
  const relevant = (Array.isArray(entries) ? entries : [])
    .filter((e) => e && (e.level === 'WARN' || e.level === 'ERROR') && e.ts >= since)
    .slice()
    .sort((a, b) => b.ts - a.ts);
  const byText = relevant.reduce((acc, e) => {
    const text = plainSentence(e.message);
    const seen = acc.get(text);
    const next = seen
      ? { ...seen, count: seen.count + 1, serious: seen.serious || e.level === 'ERROR' }
      : { text, ts: e.ts, count: 1, serious: e.level === 'ERROR' };
    return new Map(acc).set(text, next);
  }, new Map());
  return [...byText.values()].slice(0, MAX_PROBLEMS);
}

/**
 * @typedef {{ name: string, status: string }} RecorderState
 *   status is a health status: online | offline | auth | error | checking | unknown
 */

/**
 * The one line at the top of the drawer, plus its tone.
 * @param {RecorderState[]} recorders
 * @returns {{ tone: 'online'|'warn'|'offline'|'unknown', headline: string, detail: string }}
 */
export function summarize(recorders) {
  const list = Array.isArray(recorders) ? recorders : [];
  if (!list.length) {
    return { tone: 'unknown', headline: 'No recorders added yet', detail: 'Add a recorder to start watching its cameras.' };
  }
  const total = list.length;
  const online = list.filter((r) => r.status === 'online').length;
  const pending = list.filter((r) => r.status === 'checking' || r.status === 'unknown').length;
  const detail = `${online} of ${total} ${total === 1 ? 'recorder is' : 'recorders are'} online.`;
  if (online === total) return { tone: 'online', headline: 'Everything is working', detail };
  if (pending && online + pending === total) return { tone: 'unknown', headline: 'Checking your recorders…', detail };
  const down = list.filter((r) => r.status === 'offline').length;
  if (down) {
    return {
      tone: 'offline',
      headline: down === 1 ? '1 recorder is not responding' : `${down} recorders are not responding`,
      detail: `${detail} Check that the recorder is switched on and its network cable is plugged in.`,
    };
  }
  return { tone: 'warn', headline: 'A recorder needs attention', detail };
}

/**
 * "Today 10:42" or "Yesterday 18:05" (hours and minutes in the PC's locale).
 * @param {number} ts
 * @param {number} [now]
 * @returns {string}
 */
export function whenText(ts, now = Date.now()) {
  const at = new Date(ts);
  const clock = at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const today = new Date(now);
  const sameDay = at.toDateString() === today.toDateString();
  return `${sameDay ? 'Today' : 'Yesterday'} ${clock}`;
}

/** What each status dot means, in the order the help lists them. */
export const LIGHTS = Object.freeze([
  { tone: 'online', label: 'Green', text: 'Working normally.' },
  { tone: 'warn', label: 'Amber', text: 'Answering, but something needs attention, such as a wrong password.' },
  { tone: 'offline', label: 'Red', text: 'Not responding. Check its power and network cable.' },
  { tone: 'unknown', label: 'Grey', text: 'Not checked yet, or being checked now.' },
]);

/** Plain label per recorder status, for the per-recorder list. */
export const STATUS_LABEL = Object.freeze({
  online: { tone: 'online', label: 'Working' },
  offline: { tone: 'offline', label: 'Not responding' },
  auth: { tone: 'warn', label: 'Wrong password' },
  error: { tone: 'warn', label: 'Needs attention' },
  checking: { tone: 'checking', label: 'Checking…' },
  unknown: { tone: 'unknown', label: 'Not checked' },
});
