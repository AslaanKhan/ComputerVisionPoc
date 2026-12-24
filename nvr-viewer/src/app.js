import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { BodyError, createRouter, fail } from './web/http-utils.js';
import { createStaticHandler } from './web/static.js';
import { createStreamEnsurer } from './web/routes.js';
import { appRoutes } from './web/app-routes.js';
import { guardRoutes } from './web/access.js';
import { loggablePath } from './web/log-path.js';
import { createMediaAccess } from './web/media-access.js';
import { createStreamSeats } from './web/stream-seats.js';
import { createSessionOwners } from './web/list-filter.js';
import { MEDIA_PUBLIC_PATH } from './media/go2rtc.js';
import { createRequestContexts } from './web/context.js';
import { identityRoutes } from './web/identity-routes.js';
import { checkRequest, createProxyGuard, isUpgradeAllowed } from './web/guard.js';
import { clientIp } from './web/client-ip.js';
import { createMediaProxy } from './web/media-proxy.js';
import { logger as defaultLogger } from './logger.js';
import { createPlaybackStreams } from './recordings/playback-streams.js';
import { createLiveStats } from './media/live-stats.js';
import { createWarmKeeper } from './media/warm-keeper.js';
import { allowLoopbackRecorders } from './recorder-address.js';

const LIVE_NAME_RE = /^nvr_(?<id>[a-f0-9]{8})_\d{3,5}$/;

/**
 * Live start timing and the warm keeper (holding unwatched sub streams for warmSecs).
 * Only recorders whose service says so are held (not CP Plus private video: it keeps its own).
 */
function createLiveTools({ store, service, media, logger, liveStats, warmSecs }) {
  const stats = liveStats ?? createLiveStats({ logger });
  // The recorder may come from Postgres (a promise): the warm keeper waits for the answer.
  const canKeep = async (name) => {
    const nvr = await store.get(LIVE_NAME_RE.exec(name)?.groups.id ?? '');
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

/** A signed-in user's name and email (identity's account service), for evidence packs' "Exported by". */
const whoIsOf = (identity) => async (userId) => (await identity.account.me(userId))?.user ?? null;

/**
 * Builds the HTTP server (not yet listening).
 * @param {{ store: object, service: object, media: object, publicDir: string,
 *   views?: Awaited<ReturnType<typeof import('./views.js').createViewStore>>, autoConnectPort?: number,
 *   isupPort?: number, allowedHosts?: readonly string[], basePath?: string, logger?: typeof defaultLogger,
 *   clips?: ReturnType<typeof import('./clips/mp4-jobs.js').createMp4Jobs>|null, clipMaxSecs?: number, rpcConsole?: boolean }} deps
 *   `views` enables /api/views; `autoConnectPort` and `isupPort` (0 = off) are reported by /api/status.
 *   `clips` saves live clips and recording exports as MP4 (without it those routes say it is not set up).
 *   `rpcConsole` (NVR_APP_RPC_CONSOLE) turns on the installer's command console; off by default.
 *   `cpplusWrites` (NVR_APP_CPPLUS_WRITES) goes into the legacy principal's features (web/context.js).
 *   Every route runs behind its access declaration (web/access.js) with the request context.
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
 *   `proxyTrust` (web/guard.js readProxySettings): with trustProxy, every request but this computer's own
 *   needs the proxy's secret, and the client's address comes from X-Forwarded-For; off by default.
 *   `identity` (NVR_APP_AUTH=required; web/identity-routes.js): the sign-in, 2FA and account routes, and
 *   each request's principal from its session cookie. Without it every request is the legacy principal.
 *   `legacyOrgId` (Postgres mode, sign-in off): the org the legacy principal's rows live in (its database scope).
 *   `audit` (Postgres mode): where access.js writes each audited request's row (§9.1); none in JSON mode.
 *   `meter` (Postgres mode, src/tenancy/usage-meter.js): the plan's export minutes and storage for saved video;
 *   none in JSON mode (unlimited). `reachability` (src/reachability.js): the health checks' log, when the
 *   caller reads it too (server.js: the fleet view's online status); otherwise the routes keep their own.
 *   `localRecorders` (NVR_APP_LOCAL_RECORDERS): whether the page offers adding a recorder by its address;
 *   `localSearch` (src/local-search): finding recorders on this PC's network, there too;
 *   `serverLink` (src/server-link): connecting a recorder to our server, on the desktop app's engine only;
 *   `cameraAngles` (src/repos): which cameras see the same place, for the Recordings page;
 *   `kept` (src/kept): recordings played from the server's short-lived copy; null = through go2rtc only;
 *   `desktopRelease` (src/desktop-release.js): the desktop app's installer, for download.
 * @returns {import('node:http').Server}
 */
export function createApp({
  store, service, media, views, autoConnectPort = 0, isupPort = 0, publicDir, allowedHosts = [], basePath = '', logger = defaultLogger,
  clips = null, clipMaxSecs, rpcConsole = false, cpplusWrites = false, lab = false, phoneLinks = () => [], liveStats = null, warmSecs = 0, previews = null,
  settingsChanges = null, alerts = null, bookmarks = null, evidence = null, exportNotes = null, tours = null,
  allowLocalRecorders = allowLoopbackRecorders(), proxyTrust = { trustProxy: false, secret: '' }, identity = null, legacyOrgId = null, audit = null,
  meter = null, reachability = undefined, localRecorders = true, localSearch = null, serverLink = null, desktopRelease = null, kept = null, cameraAngles = null,
}) {
  const proxyGuard = createProxyGuard(proxyTrust);
  const live = createLiveTools({ store, service, media, logger, liveStats, warmSecs });
  // Recordings' play sessions: shared by the routes that open them and the player proxy.
  const playback = createPlaybackStreams({ media });
  const playbackOwners = createSessionOwners();
  const streamSeats = createStreamSeats();
  const ensureStream = createStreamEnsurer({ store, service, media, playback });
  const contexts = createRequestContexts({
    features: { rpcConsole, cpplusWrites, lab }, ipOf: (req) => clientIp(req, { trusted: proxyGuard.isTrusted(req) }),
    legacyOrgId,
    auth: identity ? {
      sessions: identity.sessions, cookies: identity.cookies, totpForPasskey: identity.totpForPasskey, policy: identity.policy,
      sources: identity.principalSources ?? [],
    } : null,
  });
  const route = createRouter(guardRoutes([...(identity ? identityRoutes(identity) : []), ...appRoutes({
    store, service, media, views, autoConnectPort, isupPort, logger, playback, ensureStream, rpcConsole, lab, phoneLinks,
    settingsChanges, alerts, allowLocalRecorders, clips, clipMaxSecs, exportNotes, evidence, bookmarks, tours, previews,
    localRecorders, localSearch, serverLink, desktopRelease, live, warmSecs, playbackOwners, kept, cameraAngles, streamSeats, meter, reachability, whoIs: identity ? whoIsOf(identity) : null,
  })], { contexts, audit, logger }));
  // Media and talk upgrades are judged like routes (spec §9.4); play sessions are known by who opened them.
  const mediaAccess = createMediaAccess({ contexts, owners: playbackOwners, seats: streamSeats, audit, logger });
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
    const rejection = proxyGuard.check(req) ?? checkRequest(req, allowedHosts);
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
      if (url.pathname.startsWith(`${MEDIA_PUBLIC_PATH}/`) && !(await mediaAccess.mayLoadPlayer(req))) {
        fail(res, 401, 'Sign in to continue.', { code: 'UNAUTHENTICATED' });
        return;
      }
      if (proxy.handleRequest(req, res, url)) return;
      if (await route(req, res, url)) return;
      if (req.method === 'GET' && !url.pathname.startsWith('/api/') && (await serveStatic(res, url.pathname))) return;
      fail(res, 404, 'Not found.', { code: 'NOT_FOUND' });
    } catch (err) {
      if (err instanceof BodyError) {
        fail(res, 400, err.message, { code: 'BAD_REQUEST' });
        return;
      }
      logger.error(`${req.method} ${loggablePath(url.pathname)} failed: ${err.stack ?? err}`);
      if (!res.headersSent) fail(res, 500, 'Something went wrong in the app. Try again; if it keeps happening, check the app log.', { code: 'INTERNAL' });
      else res.end();
    }
  });

  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (proxyGuard.check(req) || !isUpgradeAllowed(req, allowedHosts) || !stripBase(url, basePath)) {
      proxy.refuseUpgrade(socket, '403 Forbidden');
      return;
    }
    mediaAccess.judge(req, url).then((verdict) => {
      if (!verdict.ok) { proxy.refuseUpgrade(socket, verdict.status); return; }
      // The stream counts (and talk is audited as started) once the upstream took it (media-access.js).
      const onLinked = verdict.hold(socket);
      if (alerts?.talk?.handleUpgrade(req, socket, head, url, { org: verdict.org ?? null, onLinked })) return;
      proxy.handleUpgrade(req, socket, head, url, { onLinked });
    }).catch((err) => {
      logger.error(`upgrade ${loggablePath(url.pathname)} failed: ${err?.message ?? err}`);
      proxy.refuseUpgrade(socket, '500 Internal Server Error');
    });
  });

  playback.start();
  server.on('close', () => { playback.stop(); clips?.stopAll(); live.keeper?.stop(); });
  return server;
}
