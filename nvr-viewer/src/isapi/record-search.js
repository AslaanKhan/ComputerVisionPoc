// ISAPI recording search (POST /ISAPI/ContentMgmt/search): the request body and its answer.
import { parseXml, text, toArray } from './parsers.js';
import { deviceStamp, parseDeviceStamp } from '../recordings/clock.js';

export const SEARCH_PATH = '/ISAPI/ContentMgmt/search';

/** What a recorded span was recorded for, in words the page can show. */
export const RECORD_TYPES = Object.freeze(['continuous', 'motion', 'alarm', 'event', 'manual', 'other']);

/** Hikvision's record-type names (the last part of a metadataDescriptor) mapped to RECORD_TYPES. */
const TYPE_RULES = Object.freeze([
  [/^(timing|continuous|schedule|cmr)$/i, 'continuous'],
  [/^(motion|vmd|motiondetection)$/i, 'motion'],
  [/^(alarm|alarminput|alarmin|io|alarmorMotion|alarmandmotion)$/i, 'alarm'],
  [/^(manual|command)$/i, 'manual'],
  [/(detection|intrusion|linecross|region|smart|vca|face|loitering|gathering|unattended|removal|parking|fastmoving|pir|audio|scene|defocus)/i, 'event'],
]);

const escapeXml = (s) => String(s).replace(/[<>&'"]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * The search body for one or more tracks ("101" = camera 1, main stream).
 * @param {{ searchId: string, trackIds: string[], from: number, to: number, position: number,
 *   maxResults: number, withTypes?: boolean }} q  from/to are clock seconds (see clock.js)
 * @returns {string}
 */
export function buildRecordSearchXml({ searchId, trackIds, from, to, position, maxResults, withTypes = true }) {
  const tracks = trackIds.map((t) => `<trackID>${escapeXml(t)}</trackID>`).join('');
  const types = withTypes
    ? '<metadataList><metadataDescriptor>//recordType.meta.std-cgi.com</metadataDescriptor></metadataList>'
    : '';
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + '<CMSearchDescription version="1.0" xmlns="http://www.isapi.org/ver20/XMLSchema">'
    + `<searchID>${escapeXml(searchId)}</searchID>`
    + `<trackList>${tracks}</trackList>`
    + `<timeSpanList><timeSpan><startTime>${deviceStamp(from)}</startTime><endTime>${deviceStamp(to)}</endTime></timeSpan></timeSpanList>`
    + `<maxResults>${Number(maxResults)}</maxResults>`
    + `<searchResultPostion>${Number(position)}</searchResultPostion>`
    + `${types}</CMSearchDescription>`;
}

/**
 * @param {unknown} descriptor  e.g. "recordType.meta.hikvision.com/timing"
 * @returns {string} one of RECORD_TYPES
 */
export function recordTypeOf(descriptor) {
  const name = text(descriptor).split('/').pop()?.trim() ?? '';
  if (!name) return 'continuous';
  const rule = TYPE_RULES.find(([re]) => re.test(name));
  return rule ? rule[1] : 'other';
}

/**
 * @typedef {{ trackId: string, start: number, end: number, type: string }} SearchMatch
 * @typedef {{ status: 'OK'|'MORE'|'NO MATCHES'|'FAILED', count: number, matches: SearchMatch[] }} SearchPage
 */

const pageStatus = (result) => {
  const strg = text(result.responseStatusStrg).trim().toUpperCase();
  if (strg === 'MORE' || strg === 'NO MATCHES' || strg === 'OK') return strg;
  return text(result.responseStatus).trim() === 'true' ? 'OK' : 'FAILED';
};

/** One searchMatchItem, or null when its times are missing or make no sense. */
function toMatch(item) {
  const span = item?.timeSpan ?? {};
  const start = parseDeviceStamp(span.startTime);
  const end = parseDeviceStamp(span.endTime);
  if (start === null || end === null || end <= start) return null;
  const descriptors = toArray(item?.metadataMatches?.metadataDescriptor);
  return { trackId: text(item?.trackID).trim(), start, end, type: recordTypeOf(descriptors[0]) };
}

/**
 * Reads one page of a CMSearchResult.
 * @param {string|Buffer} xml @returns {SearchPage}
 */
export function parseRecordSearch(xml) {
  const result = parseXml(xml)?.CMSearchResult;
  if (!result || typeof result !== 'object') return { status: 'FAILED', count: 0, matches: [] };
  const items = toArray(result.matchList?.searchMatchItem);
  const matches = items.map(toMatch).filter(Boolean);
  return { status: pageStatus(result), count: items.length, matches };
}

/**
 * Sorts spans, clips them to [from, to] and joins spans of the same type that touch or overlap
 * (recorders split a day into files; the page only needs the covered spans).
 * @param {{ start: number, end: number, type: string }[]} spans
 * @param {number} from @param {number} to
 * @returns {{ start: number, end: number, type: string }[]}
 */
export function mergeSpans(spans, from, to, gapSecs = 1) {
  const clipped = spans
    .map((s) => ({ start: Math.max(s.start, from), end: Math.min(s.end, to), type: s.type }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  return clipped.reduce((out, s) => {
    const last = out[out.length - 1];
    if (last && last.type === s.type && s.start <= last.end + gapSecs) {
      return [...out.slice(0, -1), { ...last, end: Math.max(last.end, s.end) }];
    }
    return [...out, s];
  }, []);
}
