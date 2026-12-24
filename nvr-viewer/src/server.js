import { CONFIG } from './config.js';
import { createApp } from './app.js';
import { createJsonRepositories } from './repos/index.js';
import { createNvrService } from './nvr-service.js';
import { createMediaServer } from './media/go2rtc.js';
import { createAutoConnectServer } from './cpplus/autoconnect.js';
import { createIsupGateway } from './isup/gateway.js';
import { createCpplusManager } from './cpplus/manager.js';
import { createCpplusVideo } from './cpplus/live-video.js';
import { createSubLinkRegistry } from './cpplus/sub-links.js';
import { createPlaybackSessions } from './cpplus/playback-sessions.js';
import { createIsupKeySync } from './isup/key-sync.js';
import { createSoundRelay } from './isup/sound-relay.js';
import { logger } from './logger.js';
import { createMp4Jobs, STOP_GRACE_MS } from './clips/mp4-jobs.js';
import { networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { phoneLinks } from './web/phone-links.js';
import { readProxySettings } from './web/guard.js';
import { readAuthMode } from './web/auth-mode.js';
import { createPreviews } from './previews/index.js';
import { createKeptRecordings } from './kept/index.js';
import { createSettingsChangeService } from './settings-change/index.js';
import { createLocalSearch } from './local-search/index.js';
import { nearbyNetworks } from './local-search/nearby.js';
import { createServerLink } from './server-link/index.js';
import { createDesktopRelease } from './desktop-release.js';
import { createAlerts } from './alerts/index.js';
import { createEvidencePacks } from './evidence/packs.js';
import { findFont } from './evidence/watermark.js';
import { pathToFileURL } from 'node:url';
import { createDatabase } from './db/tx.js';
import { createPgDriver, readUrlFile, poolSizeFromEnv } from './db/pool.js';
import { readStorageConfig, runStartupChecks } from './db/startup-checks.js';
import { loadMasterKey } from './crypto/master-key.js';
import { createJsonSeal } from './crypto/json-seal.js';
import { createOrgKeys } from './crypto/org-keys.js';
import { syncCatalogue } from './policy/sync.js';
import { createBootstrap } from './platform/bootstrap.js';
import { createSessions } from './identity/sessions.js';
import { runInScope, currentScope } from './web/request-scope.js';
import { withCameraBook } from './compose/camera-book.js';
import { createUsageMeter } from './tenancy/usage-meter.js';
import { createReachabilityLog } from './reachability.js';
import { createRecorderStatus } from './compose/recorder-status.js';
import { legacySnapshot } from './web/legacy-snapshot.js';
import { createPostgresStack } from './compose/postgres-stack.js';
import { ORG_SERVICE_MODULES } from './compose/org-services.js';
import { warnIfMigrated } from './migrate-json/marker.js';

/** Docker or Podman: the network addresses seen inside are the container's own. */
const IN_CONTAINER = existsSync('/.dockerenv') || existsSync('/run/.containerenv');

/** Saved videos being written get ffmpeg's grace to finish, plus this, before the app closes. */
const CLIPS_SHUTDOWN_MS = STOP_GRACE_MS + 1_000;
/** The app exits by this time whatever is still running (above the clips' time). */
const HARD_EXIT_MS = CLIPS_SHUTDOWN_MS + 7_000;

/** Every module that gets a system() capability from here (src/db/tx.js SYSTEM_CALLERS), by path. */
export const CAPABILITY_MODULES = Object.freeze([
  'src/identity/sessions.js', 'src/identity/sign-in.js', 'src/identity/account.js', 'src/identity/mfa.js',
  'src/identity/step-up.js', 'src/identity/throttle.js', 'src/identity/recovery.js', 'src/identity/webauthn.js',
  'src/identity/email/worker.js', 'src/audit/audit.js', 'src/crypto/org-keys.js', 'src/policy/snapshot.js', 'src/repos/recorders.pg.js',
  'src/platform/support-sessions.js', 'src/platform/approvals.js', 'src/platform/bootstrap.js',
  'src/repos/live-alerts.pg.js', 'src/repos/cameras.pg.js', 'src/repos/recorder-transfer.js', 'src/repos/recorder-transfer-targets.js',
  'scripts/migrate-json-to-pg.js', 'src/tenancy/share-links.js',
  'src/platform/org-deletion.js', 'src/identity/passkey-hooks.js', 'src/identity/oidc/oidc.js', 'src/identity/close-account.js', ...ORG_SERVICE_MODULES,
]);

/** The platform org, the org today's data lives in (NVR_APP_LEGACY_ORG, default moreyeahs), and one with a data key. */
const ORG_IDS = `select o.id, o.kind, o.slug, exists (select 1 from app.org_keys k where k.org_id = o.id) as keyed
  from app.orgs o where o.kind = 'platform' or o.slug = $1 order by o.created_at`;

/** The orgs without a data key. */
const KEYLESS_ORGS = 'select o.id from app.orgs o where not exists (select 1 from app.org_keys k where k.org_id = o.id) order by o.created_at, o.id';

/** Every org, oldest first: the startup work runs once in each. */
const ALL_ORGS = 'select id from app.orgs order by created_at, id';

/**
 * The scopes the startup work runs in (saved-video notes, evidence records): one per org, each reading and
 * writing only that org, so every org's data is covered and none is written under another's.
 * @param {import('./db/tx.js').SystemDb} sys  the composition root's capability (policy-load)
 * @param {import('./features/entitlements.js').Entitlements} entitlements
 * @returns {Promise<readonly import('./web/request-scope.js').RequestScope[]>}
 */
export async function startupScopes(sys, entitlements) {
  const ids = await sys.system('policy-load', async (q) => (await q.query(ALL_ORGS)).rows.map((r) => r.id));
  return Object.freeze(ids.map((id) => Object.freeze({
    scope: Object.freeze({ orgIds: Object.freeze([id]), writeOrgId: id, userId: null, requestId: 'startup' }), entitlements,
  })));
}

/**
 * Gives every org without a data key its first one.
 * @param {import('./db/tx.js').SystemDb} sys  the composition root's capability (policy-load)
 * @param {Pick<import('./crypto/org-keys.js').OrgKeys, 'ensureForOrg'>} orgKeys
 * @returns {Promise<number>} how many were missing
 */
export async function addMissingOrgKeys(sys, orgKeys, log = logger) {
  const ids = await sys.system('policy-load', async (q) => (await q.query(KEYLESS_ORGS)).rows.map((r) => r.id));
  let made = 0;
  for (const id of ids) {
    if (!await orgKeys.ensureForOrg(id)) continue;
    made += 1;
    log.info(`Made the missing data key of org ${id}.`);
  }
  return made;
}

/**
 * Opens Postgres (NVR_APP_STORAGE=postgres, spec §2.4): the two pools from their secret files, the master key,
 * the startup checks (§15.3) and the catalogue sync. Exported for scripts/bootstrap.js (openBootstrap).
 * @param {Record<string, string|undefined>} env
 */
export async function openPostgres(env, log = logger) {
  const config = readStorageConfig(env);
  const max = poolSizeFromEnv(env);
  const app = createPgDriver({ connectionString: await readUrlFile(config.appUrlFile), max, log });
  const system = createPgDriver({ connectionString: await readUrlFile(config.systemUrlFile), max, log });
  const database = createDatabase({ app, system, log });
  const caps = Object.freeze(Object.fromEntries(CAPABILITY_MODULES.map((m) => [m, database.systemFor(m)])));
  const orgKeys = createOrgKeys({ db: caps['src/crypto/org-keys.js'], masterKey: await loadMasterKey(config.masterKeyFile) });
  const root = database.systemFor('src/server.js');
  const legacySlug = String(env.NVR_APP_LEGACY_ORG ?? '').trim() || 'moreyeahs';
  const orgs = await root.system('policy-load', async (q) => {
    await syncCatalogue(q);
    return (await q.query(ORG_IDS, [legacySlug])).rows;
  });
  const warnings = await runStartupChecks({ app, orgKeys, keyedOrgId: orgs.find((o) => o.keyed)?.id ?? null });
  warnings.forEach((w) => log.warn(w));
  // Orgs made before 2026-12-23 in the platform console have no data key. Only once the master key is known good.
  if (orgs.some((o) => o.keyed)) await addMissingOrgKeys(root, orgKeys, log);
  const ids = {
    platformOrgId: orgs.find((o) => o.kind === 'platform')?.id ?? null,
    legacyOrgId: orgs.find((o) => o.slug === legacySlug)?.id ?? null,
  };
  return { database, caps, orgKeys, ids, serverSys: root };
}

/**
 * What scripts/migrate-json-to-pg.js needs (§5.3): the database, its own system capability (reason
 * migrate-json) and the org keys with the master key. Call close() when done.
 * @param {Record<string, string|undefined>} [env]
 */
export async function openMigrateJson(env = process.env) {
  const { database, caps, orgKeys } = await openPostgres(env);
  return { db: database.db, sys: caps['scripts/migrate-json-to-pg.js'], orgKeys, close: () => database.close() };
}

/**
 * The first-run service for scripts/bootstrap.js (§11.1): a system capability for src/platform/bootstrap.js
 * and NVR_APP_PUBLIC_URL. Call close() when done.
 * @param {Record<string, string|undefined>} [env]
 */
export async function openBootstrap(env = process.env) {
  const { database, caps, orgKeys } = await openPostgres(env);
  const sessions = createSessions({ sys: caps['src/identity/sessions.js'] });
  const bootstrap = createBootstrap({ sys: caps['src/platform/bootstrap.js'], publicUrl: String(env.NVR_APP_PUBLIC_URL ?? ''), sessions, orgKeys });
  return { bootstrap, close: () => database.close() };
}

/**
 * Starts the app with the settings in the environment.
 * @returns {Promise<{ port: number, mediaPid: number|null, shutdown: () => Promise<void> }>}  port: the one it
 *   listens on (NVR_APP_PORT=0 takes a free one); mediaPid: go2rtc's process; shutdown ends this process
 */
export async function startServer() {
  // The sign-in mode first (spec §2.2): a deploy that would run open on the network stops here.
  const authMode = readAuthMode(process.env);
  authMode.warnings.forEach((w) => logger.warn(w));
  // The storage switch (§2.4): Postgres opens, checks itself and builds its services before anything else.
  // The fleet view's online status (an integrator's customers): known once the connectors below exist.
  const fleet = { status: null };
  const fleetStatus = async (ids) => (fleet.status ? fleet.status(ids) : new Map());
  const pg = readStorageConfig(process.env).storage === 'postgres' ? await startPostgres(authMode, fleetStatus) : null;
  if (!pg) await warnIfMigrated(CONFIG.dataDir, logger);
  // Proxy trust next, so a missing secret stops the start before anything runs (NVR_APP_TRUST_PROXY).
  const proxyTrust = readProxySettings(process.env);
  if (proxyTrust.trustProxy) logger.info('Proxy trust on: requests need the proxy secret; client addresses come from X-Forwarded-For.');
  const seal = createJsonSeal(process.env.NVR_APP_JSON_KEY);
  const repos = pg ? pg.stack.repos : await createJsonRepositories({
    files: {
      recorders: CONFIG.storeFile, views: CONFIG.viewsFile, tours: CONFIG.toursFile, bookmarks: CONFIG.bookmarksFile,
      exportNotesDir: CONFIG.exportNotesDir, evidenceDir: CONFIG.evidenceDir, settingsBackupsDir: CONFIG.settingsBackupsDir,
      cameraAngles: CONFIG.cameraAnglesFile,
    },
    logger, seal,
  });
  const { recorders: savedRecorders, views, tours, bookmarks, exportNotes } = repos;
  // Sound from ISUP cameras goes through a relay inside this container (see sound-relay.js).
  const soundRelay = CONFIG.isupGatewayUrl && CONFIG.isupGatewayToken
    ? createSoundRelay({ gatewayUrl: CONFIG.isupGatewayUrl, token: CONFIG.isupGatewayToken, logger })
    : null;
  const soundRelayUrl = soundRelay && (await soundRelay.start()) ? soundRelay.url : '';
  const isup = createIsupGateway({ url: CONFIG.isupGatewayUrl, token: CONFIG.isupGatewayToken, soundRelayUrl });
  if (isup.enabled) logger.info(`Hikvision recorders at other sites: ISUP gateway at ${CONFIG.isupGatewayUrl}`);
  // Each ISUP recorder's own key goes to the gateway at start, after every change, and every 30 s.
  const keySync = createIsupKeySync({ isup, listRecorders: () => (pg ? savedRecorders.allForKeySync() : savedRecorders.list()), logger });
  // Every add, edit and removal tells the key sync at once (in Postgres mode, through any request's copy).
  savedRecorders.onWrite(() => keySync.now());
  const store = savedRecorders;
  // Outside a request, CP Plus video finds a recorder of any org by its id (Postgres: a system read).
  const deviceStore = pg ? { ...store, get: (id) => savedRecorders.getByPublicId(id) } : store;
  keySync.start();
  const cpplus = createCpplusManager({ timeoutMs: CONFIG.isapiTimeoutMs });
  // CP Plus video over the private protocol, off unless NVR_APP_CPPLUS_VIDEO=1 (then RTSP is not used for them).
  // With it on and the Auto Connect listener on, recorders at other sites send their video on
  // connections they dial back to the listener (sub-links), matched here by ConnectID.
  const subLinks = CONFIG.cpplusVideo && CONFIG.autoConnectPort ? createSubLinkRegistry() : null;
  const cpplusVideo = CONFIG.cpplusVideo ? createCpplusVideo({
    store: deviceStore, cpplus, subLinks, ffmpegBin: CONFIG.ffmpegBin, maxStreams: CONFIG.cpplusMaxStreams, subLinkTls: CONFIG.cpplusSubLinkTls, logger,
  }) : null;
  if (cpplusVideo && (await cpplusVideo.start())) {
    logger.info(`CP Plus recorders${subLinks ? ' (on this network and over Auto Connect)' : ' on this network'}: live video over their private protocol.`);
  }
  // CP Plus recordings over the private protocol, off unless NVR_APP_CPPLUS_PLAYBACK=1 (needs the video above).
  const cpplusPlayback = cpplusVideo?.ready && CONFIG.cpplusPlayback
    ? createPlaybackSessions({ cpplus, video: cpplusVideo, logger }) : null;
  if (cpplusPlayback) logger.info('CP Plus recordings: playback and saving over the private protocol (NVR_APP_CPPLUS_PLAYBACK=1).');
  const nvrService = createNvrService({ timeoutMs: CONFIG.isapiTimeoutMs, isup, cpplus, cpplusVideo, cpplusPlayback });
  // Postgres: every camera list read from a recorder is noted in app.cameras (with no request too).
  const service = pg ? withCameraBook(nvrService, { cameras: repos.cameras, logger }) : nvrService;
  // What each recorder's last health check found: logged on change, and the fleet view's status.
  const reachability = createReachabilityLog({ logger });
  if (pg) fleet.status = createRecorderStatus({ recorders: () => pg.stack.roots.recorders.allForScheduler(), reachability, cpplus, isup });
  // Settings changes with a backup, a read-back and undo; CP Plus only with NVR_APP_CPPLUS_WRITES=1.
  const settingsChanges = createSettingsChangeService({ service, backups: repos.settingsBackups, cpplusWrites: CONFIG.cpplusWrites, logger });
  if (CONFIG.cpplusWrites) logger.info('CP Plus settings can be changed (NVR_APP_CPPLUS_WRITES=1).');
  // The desktop app's engine: connects a recorder of this network to our server ("Watch from anywhere").
  const serverLink = CONFIG.serverLink && !pg ? createServerLink({
    service, file: CONFIG.serverLinksFile, seal, logger, serialOf: async (nvr) => String((await service.getOverview(nvr))?.device?.serialNumber ?? '').trim(),
  }) : null;
  const localSearch = CONFIG.localSearch && !pg ? createLocalSearch({ store, logger, nearby: (adapters) => nearbyNetworks(adapters, { logger }) }) : null;
  // Live alerts and two-way talk for ISUP recorders: off unless NVR_APP_ISUP_EVENTS / NVR_APP_ISUP_GATEWAY_WS_URL.
  const alerts = isup.enabled && (CONFIG.isupEvents || CONFIG.isupGatewayWsUrl) ? await createAlerts({
    store, settings: pg ? repos.liveAlerts : null, isup, isIsup: service.isIsup, settingsFile: CONFIG.alertsFile, eventsOn: CONFIG.isupEvents,
    wsUrl: CONFIG.isupGatewayWsUrl, token: CONFIG.isupGatewayToken, logger,
  }) : null;
  alerts?.start();
  if (alerts) logger.info(`ISUP gateway: live alerts ${CONFIG.isupEvents ? 'on' : 'off'}, talk ${CONFIG.isupGatewayWsUrl ? 'on' : 'off'} (each recorder opts in).`);
  const media = createMediaServer({
    binPath: CONFIG.go2rtcBin,
    apiUrl: CONFIG.go2rtcApi,
    configPath: CONFIG.go2rtcConfigFile,
    fastProbe: CONFIG.fastProbe,
    webrtc: CONFIG.webrtc,
    streamsOnDisk: CONFIG.streamsOnDisk,
    ffmpegBin: CONFIG.ffmpegBin,
  });

  const mediaStatus = await media.start();
  if (mediaStatus.running) logger.info(`Live video: go2rtc at ${CONFIG.go2rtcApi} (password protected, proxied at ${mediaStatus.url})`);
  else logger.warn(mediaStatus.reason);
  if (mediaStatus.lowLatency) logger.info(`Low-delay live video (WebRTC) on ${CONFIG.webrtc.listen}, candidates: ${CONFIG.webrtc.candidates.join(', ') || 'none (local addresses only)'}.`);

  // Live clips and recording exports saved as MP4 (needs ffmpeg; says so when it is missing).
  const clips = createMp4Jobs({
    dir: CONFIG.clipsDir, ffmpegBin: CONFIG.ffmpegBin, maxBytes: CONFIG.clipsMaxBytes, logger,
  });
  // Evidence packs from saved recordings, and what each saved recording asked for (src/evidence).
  // Postgres: once per org, in that org's scope; the evidence records stay bound to their own org.
  const eachOrg = async (fn) => {
    if (!pg) { await fn(); return; }
    for (const s of pg.startupOrgs) await runInScope(s, fn);
  };
  const bindRecords = () => (pg && currentScope() ? pg.stack.roots.evidence.forScope(currentScope().scope) : repos.evidence);
  // Postgres: saved video counts against the plan's export minutes and storage (JSON mode: unlimited).
  const meter = pg ? createUsageMeter({ db: pg.database.db, current: currentScope }) : null;
  await eachOrg(() => exportNotes.prune((id) => clips.file(id)));
  const evidence = await createEvidencePacks({
    dir: CONFIG.evidenceDir, records: repos.evidence, bindRecords, eachOrg, meter, clips, notes: exportNotes, ffmpegBin: CONFIG.ffmpegBin,
    fontFile: findFont(CONFIG.watermarkFont), appVersion: CONFIG.appVersion, logger,
  });
  // Timeline preview pictures, off unless NVR_APP_PREVIEWS=1 (see src/previews).
  const previews = await createPreviews({ settings: CONFIG.previews, store, service, media, ffmpegBin: CONFIG.ffmpegBin, logger });
  if (previews) {
    previews.scheduler.start();
    logger.info(`Timeline pictures: one per camera every ${CONFIG.previews.everySecs} s, kept ${CONFIG.previews.keepDays} days.`);
  }
  // Recordings played from a short-lived copy, at any speed (src/kept), unless NVR_APP_KEEP_RECORDINGS=0.
  const kept = await createKeptRecordings({ settings: CONFIG.kept, ffmpegBin: CONFIG.ffmpegBin, logger });
  if (kept) logger.info(`Recordings being watched are kept for ${CONFIG.kept.keepMs / 60_000} minutes (at most ${Math.round(CONFIG.kept.maxBytes / 1048576)} MB).`);
  const server = createApp({
    store, service, media, views, autoConnectPort: CONFIG.autoConnectPort, publicDir: CONFIG.publicDir,
    isupPort: isup.enabled ? CONFIG.isupPort : 0,
    allowedHosts: CONFIG.allowedHosts, basePath: CONFIG.basePath,
    clips, clipMaxSecs: CONFIG.clipMaxSecs, rpcConsole: CONFIG.rpcConsole, cpplusWrites: CONFIG.cpplusWrites, lab: CONFIG.lab, warmSecs: CONFIG.warmSecs, previews, kept, cameraAngles: repos.cameraAngles, settingsChanges, alerts,
    localRecorders: CONFIG.localRecorders, localSearch, serverLink, desktopRelease: createDesktopRelease({ dir: CONFIG.desktopDir, logger }),
    bookmarks, evidence, exportNotes, tours, proxyTrust, identity: pg?.stack.identity ?? null, legacyOrgId: pg?.legacyOrgId ?? null, audit: pg?.stack.audit ?? null, meter, reachability,
    // For "Show QR" on a page opened at localhost: addresses a phone on this network could open,
    // worked out per request (adapters come and go). Off unless NVR_APP_PHONE_LINKS=1.
    phoneLinks: () => phoneLinks({
      interfaces: networkInterfaces(), host: CONFIG.host, port: CONFIG.port, enabled: CONFIG.phoneLinks,
      basePath: CONFIG.basePath, allowedHosts: CONFIG.allowedHosts, inContainer: IN_CONTAINER,
    }),
  });
  const listening = new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(CONFIG.port, CONFIG.host, () => { server.off('error', reject); resolve(server.address().port); });
  });

  let autoConnect = null;
  if (CONFIG.autoConnectPort) {
    autoConnect = createAutoConnectServer({
      port: CONFIG.autoConnectPort, store, sessions: service.sessions, subLinks, timeoutMs: CONFIG.isapiTimeoutMs,
      // Postgres: a recorder that signed in has its cameras listed into the camera book.
      onSignedIn: service.refreshCameras ?? null,
    });
    await autoConnect.start();
  }

  pg?.stack.start();
  const port = await listening;
  logger.info(`NVR Viewer running at http://${CONFIG.host}:${port}`);

  const shutdown = async () => {
    setTimeout(() => process.exit(0), HARD_EXIT_MS).unref();
    pg?.stack.stop();
    keySync.stop();
    alerts?.stop();
    previews?.scheduler.stop();
    await kept?.stop().catch(() => {});
    soundRelay?.stop();
    // Videos being saved are finished first (they read from go2rtc), so their files are kept.
    await clips.stopAll({ limitMs: CLIPS_SHUTDOWN_MS }).catch(() => {});
    // CP Plus streams are stopped on the recorder, one at a time and answered, before the
    // sessions close: the recorder is never left to tear several down at once.
    await cpplusVideo?.stop().catch(() => {});
    media.stop();
    autoConnect?.stop();
    service.sessions.stop();
    server.close(() => { (pg ? pg.database.close() : Promise.resolve()).finally(() => process.exit(0)); });
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return Object.freeze({ port, mediaPid: media.pid(), shutdown });
}

/**
 * Postgres mode: the database (openPostgres) and its services; the legacy principal's rows live in
 * legacyOrgId; the work done at startup (evidence records, saved-video notes) runs once in each org's scope.
 */
async function startPostgres(authMode, fleetStatus) {
  const opened = await openPostgres(process.env);
  const { legacyOrgId, platformOrgId } = opened.ids;
  if (!legacyOrgId && authMode.mode !== 'required') {
    logger.warn("Postgres mode with sign-in off, but the org for today's data is missing: run scripts/migrate-json-to-pg.js.");
  }
  const stack = createPostgresStack({
    db: opened.database.db, caps: opened.caps, orgKeys: opened.orgKeys, env: process.env, dataDir: CONFIG.dataDir,
    platformOrgId, authRequired: authMode.mode === 'required', totpForPasskey: authMode.totpForPasskey, logger, fleetStatus,
  });
  const { entitlements } = legacySnapshot({ rpcConsole: CONFIG.rpcConsole, cpplusWrites: CONFIG.cpplusWrites, lab: CONFIG.lab, now: Date.now() });
  const startupOrgs = await startupScopes(opened.serverSys, entitlements);
  logger.info(`Storage: Postgres; sign-in ${authMode.mode === 'required' ? 'required' : 'off'}.`);
  return { ...opened, stack, legacyOrgId, startupOrgs };
}

// Started only when run as the app (node src/server.js), not when scripts/bootstrap.js imports openBootstrap.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  startServer().catch((err) => {
    logger.error(`Failed to start: ${err.stack ?? err}`);
    process.exit(1);
  });
}
