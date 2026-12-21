// A CP Plus recorder's own log, read over its private-protocol session. The command sequence is
// the one PROVEN on the link (investigation/ev5/logread.mjs): log.startFind with the time span,
// log.doSeekFind pages of 100, log.stopFind. Nothing else is sent, and nothing is changed.
import { IsapiError } from '../isapi/client.js';
import { formatClock, parseClock } from '../recordings/clock.js';
import { categoryOf } from './categories.js';

export const CP_LOG_PAGE = 100;
/** The most entries read per search (20 pages); a busier day is marked as cut short. */
export const CP_LOG_MAX_ENTRIES = 2000;
/** Detail fields already shown on their own (time, camera, start/end) or that say nothing. */
const SHOWN_ELSEWHERE = new Set(['event type', 'event action', 'start time', 'end time', 'time', 'channel', 'sn']);

/** "YYYY-MM-DD HH:MM:SS", the form the recorder's log takes and gives. @param {number} secs */
const logTime = (secs) => formatClock(secs).replace('T', ' ');

/** Clock seconds of a log time, or null. @param {unknown} value */
const parseLogTime = (value) => parseClock(String(value ?? '').trim().replace(' ', 'T'));

/** Removes stray bytes the recorder's text carries (a broken "°C", control characters). */
export function cleanText(value) {
  return String(value ?? '')
    .replace(/℃/g, '°C')
    .replace(/[\u0080-\u009f]/g, '')
    .replace(/\s*â$/g, ' °C')
    .replace(/Â(?=\s|$)/g, '')
    .replace(/[\u0000-\u0009\u000b-\u001f]/g, '')
    .trim();
}

/**
 * "Key:Value" lines of an entry's detail, by lower-cased key, with the key as written.
 * @param {unknown} detail @returns {Map<string, { name: string, value: string }>}
 */
export function detailFields(detail) {
  const fields = new Map();
  for (const line of String(detail ?? '').split(/\r?\n/)) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const name = cleanText(line.slice(0, at));
    const key = name.toLowerCase();
    if (key && !fields.has(key)) fields.set(key, { name, value: cleanText(line.slice(at + 1)) });
  }
  return fields;
}

const phaseOf = (action) => {
  if (/start|begin/i.test(action ?? '')) return 'start';
  if (/end|stop/i.test(action ?? '')) return 'end';
  return null;
};

/**
 * One log item ({ Time, Type, Detail, User }) as an event, or null when its time is unreadable.
 * @param {object} item @returns {import('./pair.js').EventEntry|null}
 */
export function toCpplusEvent(item) {
  const time = parseLogTime(item?.Time);
  if (time === null) return null;
  const type = cleanText(item?.Type).replace(/\.$/, '') || 'Log entry';
  const fields = detailFields(item?.Detail ?? item?.Data);
  const field = (key) => fields.get(key)?.value ?? '';
  const channel = Number(field('channel') || NaN);
  const cameraNo = Number.isInteger(channel) && channel >= 1 ? channel : null;
  const category = categoryOf(`${type} ${field('event type')}`);
  const detail = [...fields].filter(([k, f]) => f.value && !SHOWN_ELSEWHERE.has(k)).map(([, f]) => `${f.name}: ${f.value}`).join(' · ');
  return {
    time, end: null, category, label: type, cameraNo, detail, source: 'log',
    phase: phaseOf(field('event action')), key: `${type}:${cameraNo ?? '-'}`,
  };
}

/** The params of a reply, or a plain error when the recorder refused. */
function paramsOf(reply, what) {
  if (!reply || reply.error) {
    throw new IsapiError('BAD_RESPONSE', `The recorder couldn't ${what}${reply?.error?.message ? ` (${reply.error.message})` : ''}.`);
  }
  return reply.params ?? {};
}

/**
 * Reads the recorder's log between two clock times, oldest first.
 * @param {{ rpc: (method: string, params: object|null) => Promise<object> }} session
 * @param {{ from: number, to: number, maxEntries?: number }} span  clock seconds
 * @returns {Promise<{ items: object[], truncated: boolean }>}
 */
export async function readCpplusLog(session, { from, to, maxEntries = CP_LOG_MAX_ENTRIES }) {
  const started = paramsOf(await session.rpc('log.startFind', {
    condition: { StartTime: logTime(from), EndTime: logTime(to), Translate: true, Order: 'Ascent' },
  }), 'search its log');
  const { token } = started;
  if (token === undefined) throw new IsapiError('BAD_RESPONSE', "The recorder couldn't search its log.");
  const items = [];
  try {
    for (let offset = 0; offset < maxEntries; offset += CP_LOG_PAGE) {
      const page = paramsOf(await session.rpc('log.doSeekFind', { token, offset, count: CP_LOG_PAGE }), 'read its log');
      const found = Array.isArray(page.items) ? page.items : [];
      items.push(...found);
      if (found.length < CP_LOG_PAGE) return { items, truncated: false };
    }
    return { items, truncated: true };
  } finally {
    await session.rpc('log.stopFind', { token }).catch(() => {});
  }
}
