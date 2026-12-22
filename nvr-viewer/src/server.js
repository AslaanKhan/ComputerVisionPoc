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
import { createIsupKeySync, notifyOnChange } from './isup/key-sync.js';
import { createSoundRelay } from './isup/sound-relay.js';
import { logger } from './logger.js';
import { createMp4Jobs, STOP_GRACE_MS } from './clips/mp4-jobs.js';
import { networkInterfaces } from 'node:os';
import { existsSync } from 'node:fs';
import { phoneLinks } from './web/phone-links.js';
import { readProxySettings } from './web/guard.js';
import { readAuthMode } from './web/auth-mode.js';
import { createPreviews } from './previews/index.js';
import { createSettingsChangeService } from './settings-change/index.js';
import { createAlerts } from './alerts/index.js';
import { createEvidencePacks } from './evidence/packs.js';
import { findFont } from './evidence/watermark.js';

/** Docker or Podman: the network addresses seen inside are the container's own. */
const IN_CONTAINER = existsSync('/.dockerenv') || existsSync('/run/.containerenv');

/** Saved videos being written get ffmpeg's grace to finish, plus this, before the app closes. */
const CLIPS_SHUTDOWN_MS = STOP_GRACE_MS + 1_000;
/** The app exits by this time whatever is still running (above the clips' time). */
const HARD_EXIT_MS = CLIPS_SHUTDOWN_MS + 7_000;

async function main() {
  // The sign-in mode first (spec §2.2): a deploy that would run open on the network stops here.
  const authMode = readAuthMode(process.env);
  authMode.warnings.forEach((w) => logger.warn(w));
  if (authMode.mode === 'required') {
    // createApp takes `identity` (src/identity/index.js); it is built here once the Postgres storage switch
    // (T1.11) gives this process a database.
    throw new Error('NVR_APP_AUTH=required needs the Postgres storage switch, which this build does not have yet.');
  }
  // Proxy trust next, so a missing secret stops the start before anything runs (NVR_APP_TRUST_PROXY).
  const proxyTrust = readProxySettings(process.env);
  if (proxyTrust.trustProxy) logger.info('Proxy trust on: requests need the proxy secret; client addresses come from X-Forwarded-For.');
  const repos = await createJsonRepositories({
    files: {
      recorders: CONFIG.storeFile, views: CONFIG.viewsFile, tours: CONFIG.toursFile, bookmarks: CONFIG.bookmarksFile,
      exportNotesDir: CONFIG.exportNotesDir, evidenceDir: CONFIG.evidenceDir, settingsBackupsDir: CONFIG.settingsBackupsDir,
    },
    logger,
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
  const keySync = createIsupKeySync({ isup, listRecorders: () => savedRecorders.list(), logger });
  const store = notifyOnChange(savedRecorders, () => keySync.now());
  keySync.start();
  const cpplus = createCpplusManager({ timeoutMs: CONFIG.isapiTimeoutMs });
  // CP Plus video over the private protocol, off unless NVR_APP_CPPLUS_VIDEO=1 (then RTSP is not used for them).
  // With it on and the Auto Connect listener on, recorders at other sites send their video on
  // connections they dial back to the listener (sub-links), matched here by ConnectID.
  const subLinks = CONFIG.cpplusVideo && CONFIG.autoConnectPort ? createSubLinkRegistry() : null;
  const cpplusVideo = CONFIG.cpplusVideo ? createCpplusVideo({
    store, cpplus, subLinks, ffmpegBin: CONFIG.ffmpegBin, maxStreams: CONFIG.cpplusMaxStreams, subLinkTls: CONFIG.cpplusSubLinkTls, logger,
  }) : null;
  if (cpplusVideo && (await cpplusVideo.start())) {
    logger.info(`CP Plus recorders${subLinks ? ' (on this network and over Auto Connect)' : ' on this network'}: live video over their private protocol.`);
  }
  // CP Plus recordings over the private protocol, off unless NVR_APP_CPPLUS_PLAYBACK=1 (needs the video above).
  const cpplusPlayback = cpplusVideo?.ready && CONFIG.cpplusPlayback
    ? createPlaybackSessions({ cpplus, video: cpplusVideo, logger }) : null;
  if (cpplusPlayback) logger.info('CP Plus recordings: playback and saving over the private protocol (NVR_APP_CPPLUS_PLAYBACK=1).');
  const service = createNvrService({ timeoutMs: CONFIG.isapiTimeoutMs, isup, cpplus, cpplusVideo, cpplusPlayback });
  // Settings changes with a backup, a read-back and undo; CP Plus only with NVR_APP_CPPLUS_WRITES=1.
  const settingsChanges = createSettingsChangeService({ service, backups: repos.settingsBackups, cpplusWrites: CONFIG.cpplusWrites, logger });
  if (CONFIG.cpplusWrites) logger.info('CP Plus settings can be changed (NVR_APP_CPPLUS_WRITES=1).');
  // Live alerts and two-way talk for ISUP recorders: off unless NVR_APP_ISUP_EVENTS / NVR_APP_ISUP_GATEWAY_WS_URL.
  const alerts = isup.enabled && (CONFIG.isupEvents || CONFIG.isupGatewayWsUrl) ? await createAlerts({
    store, isup, isIsup: service.isIsup, settingsFile: CONFIG.alertsFile, eventsOn: CONFIG.isupEvents,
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
  await exportNotes.prune((id) => clips.file(id));
  const evidence = await createEvidencePacks({
    dir: CONFIG.evidenceDir, records: repos.evidence, clips, notes: exportNotes, ffmpegBin: CONFIG.ffmpegBin,
    fontFile: findFont(CONFIG.watermarkFont), appVersion: CONFIG.appVersion, logger,
  });
  // Timeline preview pictures, off unless NVR_APP_PREVIEWS=1 (see src/previews).
  const previews = await createPreviews({ settings: CONFIG.previews, store, service, media, ffmpegBin: CONFIG.ffmpegBin, logger });
  if (previews) {
    previews.scheduler.start();
    logger.info(`Timeline pictures: one per camera every ${CONFIG.previews.everySecs} s, kept ${CONFIG.previews.keepDays} days.`);
  }
  const server = createApp({
    store, service, media, views, autoConnectPort: CONFIG.autoConnectPort, publicDir: CONFIG.publicDir,
    isupPort: isup.enabled ? CONFIG.isupPort : 0,
    allowedHosts: CONFIG.allowedHosts, basePath: CONFIG.basePath,
    clips, clipMaxSecs: CONFIG.clipMaxSecs, rpcConsole: CONFIG.rpcConsole, cpplusWrites: CONFIG.cpplusWrites, lab: CONFIG.lab, warmSecs: CONFIG.warmSecs, previews, settingsChanges, alerts,
    bookmarks, evidence, exportNotes, tours, proxyTrust,
    // For "Show QR" on a page opened at localhost: addresses a phone on this network could open,
    // worked out per request (adapters come and go). Off unless NVR_APP_PHONE_LINKS=1.
    phoneLinks: () => phoneLinks({
      interfaces: networkInterfaces(), host: CONFIG.host, port: CONFIG.port, enabled: CONFIG.phoneLinks,
      basePath: CONFIG.basePath, allowedHosts: CONFIG.allowedHosts, inContainer: IN_CONTAINER,
    }),
  });
  server.listen(CONFIG.port, CONFIG.host, () => {
    logger.info(`NVR Viewer running at http://${CONFIG.host}:${CONFIG.port}`);
  });

  let autoConnect = null;
  if (CONFIG.autoConnectPort) {
    autoConnect = createAutoConnectServer({
      port: CONFIG.autoConnectPort, store, sessions: service.sessions, subLinks, timeoutMs: CONFIG.isapiTimeoutMs,
    });
    await autoConnect.start();
  }

  const shutdown = async () => {
    setTimeout(() => process.exit(0), HARD_EXIT_MS).unref();
    keySync.stop();
    alerts?.stop();
    previews?.scheduler.stop();
    soundRelay?.stop();
    // Videos being saved are finished first (they read from go2rtc), so their files are kept.
    await clips.stopAll({ limitMs: CLIPS_SHUTDOWN_MS }).catch(() => {});
    // CP Plus streams are stopped on the recorder, one at a time and answered, before the
    // sessions close: the recorder is never left to tear several down at once.
    await cpplusVideo?.stop().catch(() => {});
    media.stop();
    autoConnect?.stop();
    service.sessions.stop();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err) => {
  logger.error(`Failed to start: ${err.stack ?? err}`);
  process.exit(1);
});
