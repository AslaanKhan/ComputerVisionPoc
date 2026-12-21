// CP Plus month calendar: which days of a month one camera has recordings on, asked with the
// binary frame KVMS sends (investigation/mitm/captures/2026-12-21T15-48-46-736Z, 9 requests,
// all answered). Byte for byte, the request is a bare 32-byte header:
//   [0]      0xa5
//   [8]      camera number, 1-based (KVMS sent 1 and 2 for the cameras it then searched as
//            mediaFileFind Channel 0 and 1, and plays as PlayBack channel 1 and 2)
//   [9..10]  year, little-endian (0x07ea = 2026)
//   [11]     month, 1-12
//   [20..23] 1, little-endian (constant in every request seen)
//   all other bytes 0
// The recorder answers with a 0xb6 frame: header bytes 8..31 are 0 (nothing echoes the camera,
// so requests go one at a time on a session) and the payload is 96 bytes, one per day from the
// first byte: byte i is 1 when day i+1 has recordings (seen: bytes 10, 11, 20 = 11, 12 and 21
// Dec 2026; 20 Dec searched empty on both cameras, 21 Dec played on both). Bytes past the last
// day of the month were all 0 and are not read.
import { HEADER_SIZE } from './protocol.js';
import { IsapiError } from '../isapi/client.js';
import { findFiles } from './media-find.js';

export const MONTH_QUERY_CMD = 0xa5;
export const MONTH_REPLY_CMD = 0xb6;
/** The reply's payload length in every answer seen. */
export const MONTH_REPLY_BYTES = 96;
/** The camera goes in one byte. */
export const MAX_MONTH_CAMERA = 255;
const CONSTANT_OFFSET = 20;

/** Days in a month (month 1-12). @param {number} year @param {number} month */
export const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

const isMonth = (year, month) => Number.isInteger(year) && year >= 2000 && year <= 0xffff
  && Number.isInteger(month) && month >= 1 && month <= 12;

/**
 * The 32-byte month request, as KVMS sends it.
 * @param {{ cameraNo: number, year: number, month: number }} query  cameraNo 1-based
 * @returns {Buffer}
 */
export function buildMonthQuery({ cameraNo, year, month }) {
  if (!Number.isInteger(cameraNo) || cameraNo < 1 || cameraNo > MAX_MONTH_CAMERA) throw new TypeError('Invalid camera.');
  if (!isMonth(year, month)) throw new TypeError('Invalid month.');
  const frame = Buffer.alloc(HEADER_SIZE);
  frame[0] = MONTH_QUERY_CMD;
  frame[8] = cameraNo;
  frame.writeUInt16LE(year, 9);
  frame[11] = month;
  frame.writeUInt32LE(1, CONSTANT_OFFSET);
  return frame;
}

/**
 * The days with recordings in a month reply, oldest first; null when it is not one.
 * @param {{ header: Buffer, payload: Buffer }} frame
 * @param {{ year: number, month: number }} query
 * @returns {number[]|null}
 */
export function parseMonthReply(frame, { year, month }) {
  const header = frame?.header;
  const payload = frame?.payload;
  if (!Buffer.isBuffer(header) || !Buffer.isBuffer(payload) || header.length < HEADER_SIZE) return null;
  if (header[0] !== MONTH_REPLY_CMD || payload.length !== MONTH_REPLY_BYTES) return null;
  if (!isMonth(year, month)) return null;
  const days = [];
  for (let day = 1; day <= daysInMonth(year, month); day += 1) {
    if (payload[day - 1] !== 0) days.push(day);
  }
  return days;
}

/**
 * Asks the recorder for a camera's month (the fast way). Null when the recorder or session
 * can't answer it (no answer in time, an answer that isn't a month): the caller then
 * searches day by day. A closed session still throws, as every other read does.
 * @param {{ binaryRequest?: (frame: Buffer, replyCmd: number) => Promise<{ header: Buffer, payload: Buffer }> }} session
 * @param {{ cameraNo: number, year: number, month: number }} query
 * @returns {Promise<number[]|null>}
 */
export async function queryMonthDays(session, query) {
  if (typeof session?.binaryRequest !== 'function' || query.cameraNo > MAX_MONTH_CAMERA) return null;
  let reply;
  try {
    reply = await session.binaryRequest(buildMonthQuery(query), MONTH_REPLY_CMD);
  } catch (err) {
    if (err instanceof IsapiError && err.code === 'TIMEOUT') return null;
    throw err;
  }
  return parseMonthReply(reply, query);
}

/**
 * Whether a camera recorded anything between two clock times: the mediaFileFind sequence
 * KVMS uses, reading one page at most (the fallback, a day at a time).
 * @param {{ rpc: Function }} session
 * @param {{ cameraNo: number, from: number, to: number }} query
 * @returns {Promise<boolean>}
 */
export async function cpplusDayHasRecording(session, { cameraNo, from, to }) {
  const found = await findFiles(session, { channel: cameraNo - 1, from, to, maxPages: 1 });
  return found.files.length > 0;
}
