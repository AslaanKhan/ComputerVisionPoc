// CP Plus recordings search over the private-protocol session (JSON-RPC on the main session
// only), exactly the sequence KVMS sent to the real recorder on 21 Dec 2026
// (investigation/mitm/captures/2026-12-21T15-48-46-736Z):
//   mediaFileFind.factory.create            -> result: <object id>
//   mediaFileFind.findFile  object:<id>     -> result: true, or result:false + error 285409284 (nothing recorded)
//   mediaFileFind.findNextFile {count:32}   -> params: { found, infos[] }   (repeated while found == 32)
//   mediaFileFind.close  {this:<id>}        (only after a successful findFile)
//   mediaFileFind.destroy
// The condition is { Channel (0-based), StartTime "YYYY-MM-DD HH:MM:SS", EndTime, Flags:["*"],
// Types:["dav"], VideoStream:"Main" }. Replies are parsed defensively.
import { IsapiError } from '../isapi/client.js';
import { parseClock } from '../recordings/clock.js';
import { mergeSpans } from '../isapi/record-search.js';

/** The page size KVMS asks for. */
export const FIND_PAGE = 32;
/** A day of hourly files is about 24; motion recording may be hundreds. Stop well after that. */
export const MAX_FIND_PAGES = 40;
/** The recorder's "nothing was recorded in that range" answer to findFile. */
export const NO_RECORD_CODE = 285409284;

const pad = (n) => String(n).padStart(2, '0');

/** Clock seconds as "YYYY-MM-DD HH:MM:SS" (the mediaFileFind form). @param {number} secs */
export function findTime(secs) {
  const d = new Date(secs * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/** "YYYY-MM-DD HH:MM:SS" back to clock seconds, or null. @param {unknown} text */
export const parseFindTime = (text) => parseClock(String(text ?? '').trim().replace(' ', 'T'));

const intOr = (value, fallback = 0) => (Number.isInteger(Number(value)) && value !== '' && value !== null ? Number(value) : fallback);
const list = (value) => (Array.isArray(value) ? value.map(String) : []);

/** The record kind of a file, from its Flags/Events, in the timeline's words. */
export function recordType(flags, events) {
  const all = [...flags, ...events].join(' ');
  if (/alarm/i.test(all)) return 'alarm';
  if (/motion/i.test(all)) return 'motion';
  if (/event|smart|ivs/i.test(all)) return 'event';
  if (/manual/i.test(all)) return 'manual';
  return 'continuous';
}

/**
 * One `infos[]` entry as the app uses it; null when it has no usable times.
 * @param {unknown} info
 * @returns {{ channel: number, start: number, end: number, disk: number, cluster: number,
 *   partition: number, length: number, type: string, videoStream: string }|null}
 */
export function parseFileInfo(info) {
  if (!info || typeof info !== 'object') return null;
  const start = parseFindTime(info.StartTime);
  const end = parseFindTime(info.EndTime);
  if (start === null || end === null || end <= start) return null;
  return Object.freeze({
    channel: intOr(info.Channel, -1),
    start,
    end,
    disk: intOr(info.Disk),
    cluster: intOr(info.Cluster),
    partition: intOr(info.Partition),
    length: intOr(info.Length),
    type: recordType(list(info.Flags), list(info.Events)),
    videoStream: typeof info.VideoStream === 'string' ? info.VideoStream : '',
  });
}

const refused = (what, reply) => new IsapiError('BAD_RESPONSE',
  `The recorder couldn't ${what}${reply?.error?.code ? ` (code ${reply.error.code})` : ''}.`);

/** findFile's answer: true (files to read), false (nothing recorded), or a thrown error. */
function foundAny(reply) {
  if (reply?.result === true) return true;
  if (Number(reply?.error?.code) === NO_RECORD_CODE) return false;
  throw refused('search its recordings', reply);
}

/** Reads every page of an open search. */
async function readPages(session, object, maxPages) {
  const files = [];
  for (let page = 0; page < maxPages; page += 1) {
    const reply = await session.rpc('mediaFileFind.findNextFile', { count: FIND_PAGE, object, this: object }, { object });
    if (reply?.error || !reply?.params) throw refused('read its recordings', reply);
    const infos = Array.isArray(reply.params.infos) ? reply.params.infos : [];
    files.push(...infos.map(parseFileInfo).filter(Boolean));
    const found = intOr(reply.params.found, infos.length);
    if (found < FIND_PAGE) return { files, truncated: false };
  }
  return { files, truncated: true };
}

/**
 * The recorded files of one camera between two clock times, oldest first.
 * @param {{ rpc: (method: string, params?: object|null, extra?: object) => Promise<any> }} session
 * @param {{ channel: number, from: number, to: number, maxPages?: number }} query  channel 0-based
 * @returns {Promise<{ files: ReturnType<typeof parseFileInfo>[], truncated: boolean }>}
 */
export async function findFiles(session, { channel, from, to, maxPages = MAX_FIND_PAGES }) {
  if (!Number.isInteger(channel) || channel < 0) throw new TypeError('Invalid channel.');
  const created = await session.rpc('mediaFileFind.factory.create', null);
  const object = created?.result;
  if (!Number.isInteger(object) || object === 0) throw refused('start a recordings search', created);
  let opened = false;
  try {
    const condition = {
      Channel: channel, EndTime: findTime(to), Flags: ['*'], StartTime: findTime(from), Types: ['dav'], VideoStream: 'Main',
    };
    opened = foundAny(await session.rpc('mediaFileFind.findFile', { condition }, { object }));
    if (!opened) return { files: [], truncated: false };
    const result = await readPages(session, object, maxPages);
    return { files: [...result.files].sort((a, b) => a.start - b.start), truncated: result.truncated };
  } finally {
    if (opened) await session.rpc('mediaFileFind.close', { this: object }, { object }).catch(() => {});
    await session.rpc('mediaFileFind.destroy', null, { object }).catch(() => {});
  }
}

/**
 * The file that holds `secs` or, failing that, the first one after it (playback starts there).
 * @param {{ start: number, end: number }[]} files @param {number} secs
 */
export const fileAt = (files, secs) => files.find((f) => f.start <= secs && f.end > secs)
  ?? files.find((f) => f.start > secs) ?? null;

/**
 * What each camera recorded between two clock times, one camera at a time (the recorder is a
 * small device; KVMS also searched camera by camera), in the shape the recordings routes use.
 * @param {{ rpc: Function }} session
 * @param {{ cameraNos: number[], from: number, to: number, signal?: AbortSignal }} query
 * @returns {Promise<{ cameraNo: number, segments: { start: number, end: number, type: string }[], truncated: boolean }[]>}
 */
export async function searchCpplusRecordings(session, { cameraNos, from, to, signal }) {
  const results = [];
  for (const cameraNo of cameraNos) {
    if (signal?.aborted) throw new IsapiError('CANCELLED', 'The search was cancelled.');
    const found = await findFiles(session, { channel: cameraNo - 1, from, to });
    results.push({ cameraNo, segments: mergeSpans(found.files, from, to), truncated: found.truncated });
  }
  return results;
}
