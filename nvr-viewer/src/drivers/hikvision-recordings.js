// Hikvision recordings: searching what a recorder has stored (ISAPI) and where to play it
// back over RTSP when the recorder is reached directly. Over ISUP the gateway plays it back.
import { randomUUID } from 'node:crypto';
import { IsapiError } from '../isapi/client.js';
import { buildRecordSearchXml, mergeSpans, parseRecordSearch, SEARCH_PATH } from '../isapi/record-search.js';
import { compactClock } from '../recordings/clock.js';

/** Recorders answer up to 40-50 matches a page; a day of motion recording can be hundreds. */
const PAGE_SIZE = 50;
const MAX_PAGES = 40;

/** Track id of a camera's main-stream recording ("101" for camera 1), or its sub stream's ("102"). */
export const trackIdOf = (cameraNo, streamType = 1) => `${cameraNo}0${streamType}`;

/** Some firmware refuses the record-type filter as bad XML; they then get a plain search. */
const isRefusedBody = (err) => err instanceof IsapiError && (err.status === 400 || err.code === 'FORBIDDEN');

/**
 * Every page of one camera's search.
 * @returns {Promise<{ spans: { start: number, end: number, type: string }[], truncated: boolean }>}
 */
async function searchCamera(client, cameraNo, from, to, { signal, withTypes }) {
  const searchId = randomUUID().toUpperCase();
  const spans = [];
  let position = 0;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const xml = buildRecordSearchXml({
      searchId, trackIds: [trackIdOf(cameraNo)], from, to, position, maxResults: PAGE_SIZE, withTypes,
    });
    const result = parseRecordSearch((await client.postXml(SEARCH_PATH, xml, { signal })).body);
    if (result.status === 'FAILED') throw new IsapiError('BAD_RESPONSE', "The recorder couldn't search its recordings. Try again in a moment.");
    spans.push(...result.matches);
    position += result.count;
    if (result.status !== 'MORE' || result.count === 0) return { spans, truncated: false };
  }
  return { spans, truncated: true };
}

/**
 * What each camera recorded between two clock times (see clock.js), one camera at a time.
 * @param {{ postXml: Function }} client
 * @param {{ cameraNos: number[], from: number, to: number, signal?: AbortSignal }} query
 * @returns {Promise<{ cameraNo: number, segments: { start: number, end: number, type: string }[], truncated: boolean }[]>}
 */
export async function searchRecordings(client, { cameraNos, from, to, signal }) {
  if (!client.postXml) throw new IsapiError('NOT_FOUND', "Searching recordings isn't supported for this recorder yet.");
  const results = [];
  let withTypes = true;
  for (const cameraNo of cameraNos) {
    let found;
    try {
      found = await searchCamera(client, cameraNo, from, to, { signal, withTypes });
    } catch (err) {
      if (!withTypes || !isRefusedBody(err)) throw err;
      withTypes = false;
      found = await searchCamera(client, cameraNo, from, to, { signal, withTypes });
    }
    results.push({ cameraNo, segments: mergeSpans(found.spans, from, to), truncated: found.truncated });
  }
  return results;
}

/**
 * Whether the recorder kept a camera's sub stream between two clock times (a recorder set to
 * record both streams). One search, one result at most.
 * @param {{ postXml: Function }} client @param {number} cameraNo @param {number} from @param {number} to
 * @param {{ signal?: AbortSignal }} [opts] @returns {Promise<boolean>}
 */
export async function hasSubRecording(client, cameraNo, from, to, { signal } = {}) {
  if (!client.postXml) return false;
  const xml = buildRecordSearchXml({
    searchId: randomUUID().toUpperCase(), trackIds: [trackIdOf(cameraNo, 2)], from, to, position: 0, maxResults: 1, withTypes: false,
  });
  const result = parseRecordSearch((await client.postXml(SEARCH_PATH, xml, { signal })).body);
  return result.matches.length > 0;
}

/**
 * RTSP path that plays a camera's recording from `start` to `end` (clock seconds). Hikvision
 * reads these times as its local time, even with the "Z". streamType 2 plays the sub stream's.
 * @param {number} cameraNo @param {number} start @param {number} end @param {1|2} [streamType]
 */
export const playbackRtspPath = (cameraNo, start, end, streamType = 1) =>
  `/Streaming/tracks/${trackIdOf(cameraNo, streamType)}/?starttime=${compactClock(start)}Z&endtime=${compactClock(end)}Z`;
