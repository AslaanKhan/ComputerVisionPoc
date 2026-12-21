// HTTP for the watch station, under /lab-watch/ on the lab server, with the same checks as
// /lab-findings/ (this computer only, same-site pages only, JSON writes):
//   GET status          what is being recorded and watched, the disk, the watcher browser
//   POST start          { cameras: [{ nvrId, cameraNo, name?, streams? }], record, lab, stream }
//   POST stop           { cameras: [...] | "all" }
//   POST heartbeat      { camera, state, message?, stats? } from the watch page every few seconds
import { sendJson } from '../../src/web/http-utils.js';
import { checkCaller, fail, readJson, sendError } from './findings-routes.js';
import { parseHeartbeat, parseStart, parseStop } from './watch-state.js';

export const WATCH_PREFIX = '/lab-watch/';

const routes = (station) => ({
  'GET status': async () => [200, station.status()],
  'POST start': async (body) => [200, await station.start(parseStart(body))],
  'POST stop': async (body) => {
    await station.stop(parseStop(body));
    return [200, station.status()];
  },
  'POST heartbeat': async (body) => [200, { known: station.heartbeat(parseHeartbeat(body)) }],
});

/**
 * @param {ReturnType<typeof import('./watch-station.js').createWatchStation> | null} station null when it could not start
 */
export function createWatchHandler(station) {
  const table = station ? routes(station) : {};
  const paths = new Set(['status', 'start', 'stop', 'heartbeat']);
  return async (req, res, rest) => {
    try {
      checkCaller(req);
      if (!station) throw fail(503, 'The watch station is not available; see the lab server output');
      const route = table[`${req.method} ${rest}`];
      if (!route) throw paths.has(rest) ? fail(405, 'Method not allowed') : fail(404, 'Not found');
      const body = req.method === 'POST' ? await readJson(req) : null;
      const [status, data] = await route(body);
      return sendJson(res, status, { success: true, data, error: null });
    } catch (err) {
      return sendError(res, err);
    }
  };
}
