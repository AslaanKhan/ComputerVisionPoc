// HTTP for recorded video, under /lab-findings/ with the same checks as the rest of it:
//   GET recordings?camera=&from=&to=   which files cover a time (JSON envelope)
//   PUT recordings/<id>                { kept?, note? }: keep a file past the retention, with a note
//   GET video/<camera dir>/<file>      a file, with Range so the video element can seek
// Only names the recorder makes are served (video-files.js), so no other file can be reached.
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { sendJson } from '../../src/web/http-utils.js';
import { badRequest, cameraKey, number, text, MAX_TIME } from './findings-validate.js';
import { checkCaller, fail, readJson, sendError } from './findings-routes.js';
import { parseRange } from './http-range.js';
import { videoPath } from './video-files.js';

const safeDecode = (s) => {
  try { return decodeURIComponent(s); } catch { return ''; }
};

export const isVideoRoute = (rest) => rest === 'recordings' || rest.startsWith('recordings/') || rest.startsWith('video/');
const RECORDING_ID = /^recordings\/([1-9]\d{0,8})$/;
const MAX_NOTE = 200;

/** PUT recordings/<id> — { kept?: boolean, note?: text or null }, at least one. */
export function parseRecordingUpdate(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Send a JSON object');
  if (!('kept' in body) && !('note' in body)) throw badRequest('Send { kept } and/or { note }');
  if ('kept' in body && typeof body.kept !== 'boolean') throw badRequest('kept must be true or false');
  return Object.freeze({
    ...('kept' in body ? { kept: body.kept } : {}),
    ...('note' in body ? { note: text(body.note, 'note', MAX_NOTE, { optional: true }) } : {}),
  });
}

const queryTime = (params, key) => {
  const raw = params.get(key);
  if (raw === null || raw === '') return null;
  if (!/^\d{1,16}$/.test(raw)) throw fail(400, `${key} must be a whole number`);
  return number(Number(raw), key, 0, MAX_TIME, { integer: true });
};

/** GET recordings?camera=&from=&to= */
export function parseRecordingsQuery(params) {
  const camera = params.get('camera');
  return Object.freeze({ camera: camera ? cameraKey(camera) : null, from: queryTime(params, 'from'), to: queryTime(params, 'to') });
}

async function sendVideo(req, res, file) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw fail(404, 'No such video');
  const range = parseRange(req.headers.range, info.size);
  const head = { 'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...head, 'Content-Range': `bytes */${info.size}` }).end();
    return;
  }
  const { start, end } = range ?? { start: 0, end: info.size - 1 };
  res.writeHead(range ? 206 : 200, {
    ...head, 'Content-Length': Math.max(0, end - start + 1), ...(range ? { 'Content-Range': `bytes ${start}-${end}/${info.size}` } : {}),
  });
  if (req.method === 'HEAD' || info.size === 0) { res.end(); return; }
  const body = createReadStream(file, { start, end });
  body.on('error', () => res.destroy());
  res.on('close', () => body.destroy());
  body.pipe(res);
}

async function updateRecording(req, res, recordings, id) {
  if (req.method !== 'PUT') throw fail(405, 'Method not allowed');
  if (!recordings) throw fail(503, 'The findings database is not available; see the lab server output');
  const change = parseRecordingUpdate(await readJson(req));
  return sendJson(res, 200, { success: true, data: recordings.mark(id, change), error: null });
}

/**
 * @param {{ recordings: ReturnType<typeof import('./recordings-db.js').createRecordingsStore> | null, videoDir: string }} deps
 */
export function createVideoHandler({ recordings, videoDir }) {
  return async (req, res, rest, url) => {
    try {
      checkCaller(req);
      const idMatch = RECORDING_ID.exec(rest);
      if (idMatch) return await updateRecording(req, res, recordings, Number(idMatch[1]));
      if (rest.startsWith('recordings/')) throw fail(404, 'Not found');
      if (req.method !== 'GET' && req.method !== 'HEAD') throw fail(405, 'Method not allowed');
      if (rest === 'recordings') {
        if (!recordings) throw fail(503, 'The findings database is not available; see the lab server output');
        return sendJson(res, 200, { success: true, data: recordings.list(parseRecordingsQuery(url.searchParams)), error: null });
      }
      const file = videoPath(videoDir, safeDecode(rest.slice('video/'.length)));
      if (!file) throw fail(404, 'No such video');
      return await sendVideo(req, res, file);
    } catch (err) {
      return sendError(res, err);
    }
  };
}
