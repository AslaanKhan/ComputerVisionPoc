import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BodyError, createRouter, fail } from './web/http-utils.js';
import { createStaticHandler } from './web/static.js';
import { buildRoutes, createStreamEnsurer } from './web/routes.js';
import { checkRequest, isUpgradeAllowed } from './web/guard.js';
import { createMediaProxy } from './web/media-proxy.js';
import { logger as defaultLogger } from './logger.js';
import { createReachabilityLog } from './reachability.js';
import { createPlaybackStreams } from './recordings/playback-streams.js';
import { clipRoutes } from './web/clip-routes.js';
import { liveRoutes } from './web/live-routes.js';
import { previewRoutes } from './web/preview-routes.js';
import { settingsChangeRoutes } from './web/settings-change-routes.js';
import { alertRoutes } from './web/alert-routes.js';
import { bookmarkRoutes } from './web/bookmark-routes.js';
import { evidenceRoutes } from './web/evidence-routes.js';
import { tourRoutes } from './web/tour-routes.js';
import { createLiveStats } from './media/live-stats.js';
import { createWarmKeeper } from './media/warm-keeper.js';
import { allowLoopbackRecorders } from './recorder-address.js';
import { certificateRoutes } from './web/certificate-routes.js';
import { createRecorderLifecycle } from './recorder-lifecycle.js';

const LIVE_NAME_RE = /^nvr_(?<id>[a-f0-9]{8})_\d{3,5}$/;

/**
 * Live start timing and the warm keeper (holding unwatched sub streams for warmSecs).
 * Only recorders whose service says so are held (not CP Plus private video: it keeps its own).
 */
function createLiveTools({ store, service, media, logger, liveStats, warmSecs }) {
  const stats = liveStats ?? createLiveStats({ logger });
  const canKeep = (name) => {
    const nvr = store.get(LIVE_NAME_RE.exec(name)?.groups.id ?? '');
    return Boolean(nvr && service.keepsWarm?.(nvr));
  };
  const keeper = warmSecs > 0
    ? createWarmKeeper({ target: () => media.target(), holdMs: warmSecs * 1000, canKeep, logger })
    : null;
  return { stats, keeper };
}

/**
 * Removes the base path prefix from a URL's pathname in place.
 * @param {URL} url @param {string} basePath  "" or e.g. "/nvr"
 * @returns {boolean} false when the path is outside the base path
 */
function stripBase(url, basePath) {
  if (!basePath) return true;
  if (url.pathname === basePath) { url.pathname = '/'; return true; }
  if (url.pathname.startsWith(`${basePath}/`)) { url.pathname = url.pathname.slice(basePath.length); return true; }
  return false;
}

/**
 * Builds the HTTP server (not yet listening).
 * @param {{ store: object, service: object, media: object, publicDir: string,
 *   views?: Awaited<ReturnType<typeof import('./views.js').createViewStore>>, autoConnectPort?: number,
 *   isupPort?: number, allowedHosts?: readonly string[], basePath?: string, logger?: typeof defaultLogger,
 *   clips?: ReturnType<typeof import('./clips/mp4-jobs.js').createMp4Jobs>|null, clipMaxSecs?: number, rpcConsole?: boolean }} deps
 *   `views` enables /api/views; `autoConnectPort` and `isupPort` (0 = off) are reported by /api/status.
 *   `clips` saves live clips and recording exports as MP4 (without it those routes say it is not set up).
 *   `rpcConsole` (NVR_APP_RPC_CONSOLE) turns on the installer's command console; off by default.
 *   `lab` (NVR_APP_LAB) lets the page show the AI lab, which is internal; off by default.
 *   `phoneLinks`: () => this app's network addresses for phones (web/phone-links.js), worked out per
 *   request and shown by /api/status to a local, direct page only.
 *   `liveStats` times live starts (a new one by default); `warmSecs` (NVR_APP_WARM_SECS, 0 = off)
 *   keeps unwatched sub streams running that long. `previews` (src/previews, NVR_APP_PREVIEWS) serves
 *   the timeline pictures; without it those routes say they are off. `settingsChanges`
 *   (src/settings-change) changes recorder settings with backup and undo; without it those routes say so.
 *   `alerts` (src/alerts): live alerts and two-way talk for ISUP recorders; off without it.
 *   `bookmarks` (src/bookmarks) and `evidence` (src/evidence packs) serve those routes; each says it is
 *   not set up without it. `exportNotes` (clips/export-notes.js) keeps what each saved recording asked for.
 *   `tours` (src/tours.js) keeps the wall tours; without it /api/tours says it is not set up.
 *   `allowLocalRecorders`: whether recorders may be at this computer's own address (loopback);
 *   by default only while the server listens on this computer alone (src/recorder-address.js).
 * @returns {import('node:http').Server}
 */
export function createApp({
  store, service, media, views, autoConnectPort = 0, isupPort = 0, publicDir, allowedHosts = [], basePath = '', logger = defaultLogger,
  clips = null, clipMaxSecs, rpcConsole = false, lab = false, phoneLinks = () => [], liveStats = null, warmSecs = 0, previews = null,
  settingsChanges = null, alerts = null, bookmarks = null, evidence = null, exportNotes = null, tours = null,
  allowLocalRecorders = allowLoopbackRecorders(),
}) {
  const findNvr = (res, id) => {
    const nvr = store.get(id);
    if (!nvr) fail(res, 404, 'Recorder not found.', { code: 'NOT_FOUND' });
    return nvr;
  };
  const live = createLiveTools({ store, service, media, logger, liveStats, warmSecs });
  // Recordings' play sessions: shared by the routes that open them and the player proxy.
  const playback = createPlaybackStreams({ media });
  const ensureStream = createStreamEnsurer({ store, service, media, playback });
  const route = createRouter([
    ...buildRoutes({
      store, service, media, views, autoConnectPort, isupPort, reachability: createReachabilityLog({ logger }), playback, rpcConsole, lab, phoneLinks,
      lifecycle: createRecorderLifecycle({ settingsChanges, alerts }), allowLocalRecorders,
    }),
    ...clipRoutes({ store, service, clips, ensureStream, playback, clipMaxSecs, notes: exportNotes }),
    ...evidenceRoutes({ store, packs: evidence }),
    ...bookmarkRoutes({ store, bookmarks }),
    ...certificateRoutes({ store, service }),
    ...tourRoutes({ tours, views, store }),
    ...liveRoutes({ store, stats: live.stats, keeper: live.keeper, warmSecs: live.keeper ? warmSecs : 0 }),
    ...previewRoutes({ findNvr, previews }),
    ...alertRoutes({ store, alerts }),
    ...settingsChangeRoutes({
      store, changes: settingsChanges,
      cameraNos: async (nvr) => (await service.listCameras(nvr)).map((c) => c.cameraNo).filter(Number.isInteger),
    }),
  ]);
  const serveStatic = createStaticHandler(publicDir);
  const proxy = createMediaProxy(media, { ensureStream, stats: live.stats, keeper: live.keeper });
  // index.html with its <base href> set so a sub-path deployment loads assets/API correctly.
  const indexHtml = readFileSync(path.join(publicDir, 'index.html'), 'utf8')
    .replace('<base href="/">', `<base href="${basePath}/">`);
  const serveIndex = (res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    res.end(indexHtml);
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const rejection = checkRequest(req, allowedHosts);
    if (rejection) {
      fail(res, rejection.status, rejection.message, { code: rejection.code });
      return;
    }
    if (!stripBase(url, basePath)) {
      fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
      return;
    }
    try {
      if (req.method === 'GET' && url.pathname === '/') { serveIndex(res); return; }
      if (proxy.handleRequest(req, res, url)) return;
      if (await route(req, res, url)) return;
      if (req.method === 'GET' && !url.pathname.startsWith('/api/') && (await serveStatic(res, url.pathname))) return;
      fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof BodyError) {
        fail(res, 400, err.message, { code: 'BAD_REQUEST' });
        return;
      }
      logger.error(`${req.method} ${url.pathname} failed: ${err.stack ?? err}`);
      if (!res.headersSent) fail(res, 500, 'Something went wrong in the app. Try again; if it keeps happening, check the app log.', { code: 'INTERNAL' });
      else res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!isUpgradeAllowed(req, allowedHosts) || !stripBase(url, basePath)) {
      proxy.refuseUpgrade(socket, '403 Forbidden');
      return;
    }
    if (alerts?.talk?.handleUpgrade(req, socket, head, url)) return;
    proxy.handleUpgrade(req, socket, head, url);
  });

  playback.start();
  server.on('close', () => { playback.stop(); clips?.stopAll(); live.keeper?.stop(); });
  return server;
}
