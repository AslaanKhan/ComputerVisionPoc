// Hikvision month calendar: which days of a month one camera has recordings on. A read, the
// same one the recorder's own web page makes for its playback calendar:
//   POST /ISAPI/ContentMgmt/record/tracks/<trackId>/dailyDistribution
//   <trackDailyParam><year>2026</year><monthOfYear>12</monthOfYear></trackDailyParam>
// answered with <trackDailyDistribution><dayList><day><dayOfMonth>21</dayOfMonth>
// <record>true</record>…</day>…</dayList></trackDailyDistribution>. Works the same through the
// ISUP gateway's ISAPI tunnel. When a recorder refuses it, a one-result CMSearchDescription a
// day answers instead (the fallback).
import { randomUUID } from 'node:crypto';
import { IsapiError } from '../isapi/client.js';
import { parseXml, text, toArray } from '../isapi/parsers.js';
import { buildRecordSearchXml, parseRecordSearch, SEARCH_PATH } from '../isapi/record-search.js';
import { trackIdOf } from './hikvision-recordings.js';

/** @param {string} trackId @returns {string} */
export const dailyDistributionPath = (trackId) => `/ISAPI/ContentMgmt/record/tracks/${encodeURIComponent(trackId)}/dailyDistribution`;

/**
 * The request body. @param {{ year: number, month: number }} query @returns {string}
 */
export function buildDailyDistributionXml({ year, month }) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) throw new TypeError('Invalid month.');
  return '<?xml version="1.0" encoding="UTF-8"?>'
    + `<trackDailyParam><year>${year}</year><monthOfYear>${month}</monthOfYear></trackDailyParam>`;
}

const daysIn = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/**
 * The days with recordings in an answer, oldest first; null when it isn't a day list.
 * @param {string|Buffer} xml @param {{ year: number, month: number }} query
 * @returns {number[]|null}
 */
export function parseDailyDistribution(xml, { year, month }) {
  let doc;
  try {
    doc = parseXml(xml)?.trackDailyDistribution;
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || !('dayList' in doc)) return null;
  const last = daysIn(year, month);
  const days = new Set();
  for (const day of toArray(doc.dayList?.day)) {
    const n = Number(text(day?.dayOfMonth).trim());
    const recorded = text(day?.record).trim().toLowerCase() === 'true';
    if (recorded && Number.isInteger(n) && n >= 1 && n <= last) days.add(n);
  }
  return [...days].sort((a, b) => a - b);
}

/**
 * Answers that mean "this recorder doesn't do that": the day-by-day search is tried instead.
 * Lost connections, timeouts and refused logins are not among them (the fallback would fail too).
 */
const isRefusal = (err) => err instanceof IsapiError && (
  err.code === 'NOT_FOUND' || err.code === 'FORBIDDEN' || err.code === 'BAD_RESPONSE'
  || (err.code === 'HTTP_ERROR' && err.status !== 401 && err.status !== 429));

/**
 * Asks the recorder for a camera's month (the fast way); null when it refused.
 * @param {{ postXml?: Function }} client
 * @param {{ cameraNo: number, year: number, month: number, signal?: AbortSignal }} query
 * @returns {Promise<number[]|null>}
 */
export async function hikvisionMonthDays(client, { cameraNo, year, month, signal }) {
  if (!client?.postXml) throw new IsapiError('NOT_FOUND', "Searching recordings isn't supported for this recorder yet.");
  let res;
  try {
    res = await client.postXml(dailyDistributionPath(trackIdOf(cameraNo)), buildDailyDistributionXml({ year, month }), { signal });
  } catch (err) {
    if (isRefusal(err)) return null;
    throw err;
  }
  return parseDailyDistribution(res?.body ?? '', { year, month });
}

/**
 * Whether a camera's main stream has anything recorded between two clock times: one
 * CMSearchDescription asking for a single result (the fallback, a day at a time).
 * @param {{ postXml: Function }} client
 * @param {{ cameraNo: number, from: number, to: number, signal?: AbortSignal }} query
 * @returns {Promise<boolean>}
 */
export async function hikvisionDayHasRecording(client, { cameraNo, from, to, signal }) {
  const xml = buildRecordSearchXml({
    searchId: randomUUID().toUpperCase(), trackIds: [trackIdOf(cameraNo)], from, to, position: 0, maxResults: 1, withTypes: false,
  });
  const result = parseRecordSearch((await client.postXml(SEARCH_PATH, xml, { signal })).body);
  if (result.status === 'FAILED') throw new IsapiError('BAD_RESPONSE', "The recorder couldn't search its recordings. Try again in a moment.");
  return result.matches.length > 0;
}
