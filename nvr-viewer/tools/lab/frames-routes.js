// HTTP for the "keep every frame of each person" test, under /lab-findings/frames/ with the same checks
// as the rest of the findings server (this computer only, JSON writes):
//   POST   frames/sessions                    { camera, cameraName?, source, minutes? } → a new test session
//   GET    frames/sessions                    every session, newest first
//   GET    frames/sessions/<id>               its people and the summary of the picks
//   GET    frames/sessions/<id>/tracks/<t>    one person's frames, sharpest first, picks marked
//   POST   frames/sessions/<id>/crops         { crops, picks } (409 once the session has ended)
//   POST   frames/sessions/<id>/stop          { dropped? }
//   DELETE frames/sessions/<id>               the session, its rows and its pictures
//   GET    frames/files/<id>/<track>-<seq>.jpg
//   GET    frames/wanted, PUT frames/wanted   { camera, on, minutes? }: the Watch cameras switch per camera
import { sendJson } from '../../src/web/http-utils.js';
import { checkCaller, fail, readJson, sendError } from './findings-routes.js';
import { parseBatch, parseSessionStart, parseStop, parseWanted } from './frames-validate.js';

export const FRAMES_PREFIX = 'frames/';
export const MAX_BATCH_BYTES = 6 * 1024 * 1024;
const MAX_SMALL_BYTES = 16 * 1024;
const ID = '([1-9]\\d{0,9})';
const SESSION = new RegExp(`^sessions/${ID}$`);

export const isFrameRoute = (rest) => rest.startsWith(FRAMES_PREFIX);

const routes = (frames) => [
  ['POST', /^sessions$/, async ({ body }) => [201, frames.start(parseSessionStart(body))]],
  ['GET', /^sessions$/, async () => [200, frames.list()]],
  ['GET', SESSION, async ({ m }) => [200, frames.session(Number(m[1]))]],
  ['DELETE', SESSION, async ({ m }) => [200, await frames.remove(Number(m[1]))]],
  ['GET', new RegExp(`^sessions/${ID}/tracks/(\\d{1,10})$`), async ({ m }) => [200, frames.track(Number(m[1]), Number(m[2]))]],
  ['POST', new RegExp(`^sessions/${ID}/crops$`), async ({ body, m }) => [200, await frames.addBatch(Number(m[1]), parseBatch(body))]],
  ['POST', new RegExp(`^sessions/${ID}/stop$`), async ({ body, m }) => [200, frames.stop(Number(m[1]), parseStop(body))]],
  ['GET', /^wanted$/, async () => [200, await frames.wanted()]],
  ['PUT', /^wanted$/, async ({ body }) => [200, await frames.setWanted(parseWanted(body))]],
];

const FILE = new RegExp(`^files/${ID}/([^/]{1,40})$`);

async function sendFile(res, frames, m) {
  const bytes = await frames.file(Number(m[1]), m[2]);
  res.writeHead(200, {
    'Content-Type': 'image/jpeg', 'Content-Length': bytes.length, 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff',
  });
  res.end(bytes);
}

/**
 * @param {ReturnType<typeof import('./frames-store.js').createFramesStore> | null} frames null without the findings database
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse, rest: string) => Promise<void>}
 *   rest: the path after /lab-findings/ (starting with frames/)
 */
export function createFramesHandler(frames) {
  const table = frames ? routes(frames) : [];
  return async (req, res, rest) => {
    try {
      checkCaller(req);
      if (!frames) throw fail(503, 'The findings database is not available; see the lab server output');
      const sub = rest.slice(FRAMES_PREFIX.length);
      const file = req.method === 'GET' && FILE.exec(sub);
      if (file) return await sendFile(res, frames, file);
      const route = table.find(([method, pattern]) => method === req.method && pattern.test(sub));
      if (!route) throw table.some(([, pattern]) => pattern.test(sub)) ? fail(405, 'Method not allowed') : fail(404, 'Not found');
      const big = route[1].source.endsWith('/crops$');
      const body = req.method === 'POST' || req.method === 'PUT' ? await readJson(req, big ? MAX_BATCH_BYTES : MAX_SMALL_BYTES) : null;
      const [status, data] = await route[2]({ body, m: route[1].exec(sub) });
      return sendJson(res, status, { success: true, data, error: null });
    } catch (err) {
      return sendError(res, err);
    }
  };
}
