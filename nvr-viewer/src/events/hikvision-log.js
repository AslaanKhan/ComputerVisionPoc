// A Hikvision recorder's own log (POST /ISAPI/ContentMgmt/logSearch, read only), and the
// recordings it marked as made for an event (the recording search with its record types).
// Over ISUP both go through the gateway's ISAPI passthrough unchanged.
import { randomUUID } from 'node:crypto';
import { IsapiError } from '../isapi/client.js';
import { parseXml, text, toArray } from '../isapi/parsers.js';
import { deviceStamp, parseDeviceStamp } from '../recordings/clock.js';
import { categoryOf, humanize } from './categories.js';

export const LOG_SEARCH_PATH = '/ISAPI/ContentMgmt/logSearch';
const LOG_META = 'log.std-cgi.com';
export const HK_LOG_PAGE = 100;
/** The most entries read per search, all log types together; more is marked as cut short. */
export const HK_LOG_MAX_ENTRIES = 2000;

const escapeXml = (s) => String(s).replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The search body. `logType` is a major type ("Alarm", "Exception", "Operation",
 * "Information"); empty asks for every entry.
 * @param {{ searchId: string, logType?: string, from: number, to: number, position: number, maxResults: number }} q
 * @returns {string}
 */
export function buildLogSearchXml({ searchId, logType = '', from, to, position, maxResults }) {
  const metaId = logType ? `${LOG_META}/${logType}` : LOG_META;
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<CMSearchDescription version="1.0" xmlns="http://www.isapi.org/ver20/XMLSchema">'
    + `<searchID>${escapeXml(searchId)}</searchID>`
    + `<metaId>${escapeXml(metaId)}</metaId>`
    + `<timeSpanList><timeSpan><startTime>${deviceStamp(from)}</startTime><endTime>${deviceStamp(to)}</endTime></timeSpan></timeSpanList>`
    + `<maxResults>${Number(maxResults)}</maxResults>`
    + `<searchResultPostion>${Number(position)}</searchResultPostion>`
    + '</CMSearchDescription>';
}

/** The first of several possible names a field goes by on different firmware. */
const pick = (obj, names) => {
  for (const name of names) {
    const value = text(obj?.[name]).trim();
    if (value) return value;
  }
  return '';
};

/**
 * @typedef {{ major: string, minor: string, time: number, channel: number|null, user: string,
 *   ip: string, info: string }} LogItem
 */

/** One searchMatchItem, or null without a readable time. @returns {LogItem|null} */
function toLogItem(item) {
  const d = item?.logDescriptor ?? item;
  const time = parseDeviceStamp(pick(d, ['StartDateTime', 'startDateTime', 'startTime', 'time']));
  if (time === null) return null;
  const [major = '', ...rest] = pick(d, ['metaId', 'metaID']).replace(/^[^/]*\//, '').split('/');
  const channel = Number(pick(d, ['channelNo', 'chanNo', 'channelID', 'channelId', 'channel', 'cameraNo']));
  return {
    major, minor: rest.join('/'), time,
    channel: Number.isInteger(channel) && channel >= 1 ? channel : null,
    user: pick(d, ['userName']), ip: pick(d, ['ipAddress']), info: pick(d, ['infoContent', 'paraType']),
  };
}

const pageStatus = (result) => {
  const strg = text(result.responseStatusStrg).trim().toUpperCase();
  if (strg === 'MORE' || strg === 'NO MATCHES' || strg === 'OK') return strg;
  return text(result.responseStatus).trim() === 'true' ? 'OK' : 'FAILED';
};

/**
 * One page of a log search answer.
 * @param {string|Buffer} xml @returns {{ status: string, count: number, items: LogItem[] }}
 */
export function parseLogSearch(xml) {
  const result = parseXml(xml)?.CMSearchResult;
  if (!result || typeof result !== 'object') return { status: 'FAILED', count: 0, items: [] };
  const raw = toArray(result.matchList?.searchMatchItem);
  return { status: pageStatus(result), count: raw.length, items: raw.map(toLogItem).filter(Boolean) };
}

const PHASE_RE = /(start|begin|stop|end)$/i;

/**
 * A log item as an event: "Alarm/motionStart" -> motion, "Motion", phase start.
 * @param {LogItem} item @returns {import('./pair.js').EventEntry}
 */
export function toHikvisionEvent(item) {
  const minor = item.minor || item.major || 'entry';
  const suffix = PHASE_RE.exec(minor)?.[1]?.toLowerCase() ?? '';
  const base = suffix ? minor.slice(0, -suffix.length) : minor;
  let category = categoryOf(minor);
  if (category === 'other' && /^alarm$/i.test(item.major)) category = 'alarm';
  const detail = [item.info, item.user ? `User: ${item.user}` : '', item.ip ? `Address: ${item.ip}` : ''].filter(Boolean).join(' · ');
  return {
    time: item.time, end: null, category, label: humanize(base) || humanize(minor), cameraNo: item.channel, detail, source: 'log',
    phase: suffix ? (/start|begin/.test(suffix) ? 'start' : 'end') : null, key: `${base.toLowerCase()}:${item.channel ?? '-'}`,
  };
}

/** Some firmware refuse a typed metaId as bad XML; they then get the whole log, filtered here. */
const isRefusedBody = (err) => err instanceof IsapiError && (err.status === 400 || err.code === 'FORBIDDEN');

/** Every page of one log type, up to `room` entries. */
async function searchLogType(client, { logType, from, to, signal, room }) {
  const searchId = randomUUID().toUpperCase();
  const items = [];
  let position = 0;
  while (items.length < room) {
    const xml = buildLogSearchXml({ searchId, logType, from, to, position, maxResults: HK_LOG_PAGE });
    const page = parseLogSearch((await client.postXml(LOG_SEARCH_PATH, xml, { signal })).body);
    if (page.status === 'FAILED') throw new IsapiError('BAD_RESPONSE', "The recorder couldn't search its log. Try again in a moment.");
    // Some firmware answer every type whatever was asked: keep the asked one only.
    items.push(...page.items.filter((i) => !logType || !i.major || i.major.toLowerCase() === logType.toLowerCase()));
    position += page.count;
    if (page.status !== 'MORE' || page.count === 0) return { items, truncated: false };
  }
  return { items: items.slice(0, room), truncated: true };
}

/**
 * The log entries of the given major types between two clock times.
 * @param {{ postXml: Function }} client
 * @param {{ logTypes: readonly string[], from: number, to: number, signal?: AbortSignal }} query
 * @returns {Promise<{ items: LogItem[], truncated: boolean }>}
 */
export async function readHikvisionLog(client, { logTypes, from, to, signal }) {
  if (!client.postXml) throw new IsapiError('NOT_FOUND', "This recorder's log can't be read from here.");
  const items = [];
  let truncated = false;
  for (const logType of logTypes) {
    const room = HK_LOG_MAX_ENTRIES - items.length;
    if (room <= 0) { truncated = true; break; }
    let found;
    try {
      found = await searchLogType(client, { logType, from, to, signal, room });
    } catch (err) {
      if (!isRefusedBody(err)) throw err;
      const all = await searchLogType(client, { logType: '', from, to, signal, room: HK_LOG_MAX_ENTRIES });
      const wanted = new Set(logTypes.map((t) => t.toLowerCase()));
      return { items: all.items.filter((i) => wanted.has(i.major.toLowerCase())), truncated: all.truncated };
    }
    items.push(...found.items);
    truncated ||= found.truncated;
  }
  return { items, truncated };
}
