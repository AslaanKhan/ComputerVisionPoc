import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
import { readClipMaxSecs, readClipsMaxGb } from './clips/clip-sources.js';
import { readWebrtcSettings } from './media/webrtc-config.js';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const IS_WINDOWS = process.platform === 'win32';
const DEFAULT_APP_PORT = 8787;
const DEFAULT_GO2RTC_API = 'http://127.0.0.1:1984';
/** How long to wait for an NVR answer. Some recorders take several seconds per request. */
export const DEFAULT_TIMEOUT_MS = 15_000;
const MIN_TIMEOUT_MS = 2_000;
const MAX_TIMEOUT_MS = 60_000;

/**
 * Reads the NVR timeout from an environment value; anything that is not a whole number of
 * milliseconds between 2 s and 60 s gives the default.
 * @param {string|undefined} raw
 * @returns {number}
 */
export function readTimeoutMs(raw) {
  if (!/^\d+$/.test(raw ?? '')) return DEFAULT_TIMEOUT_MS;
  const ms = Number(raw);
  return ms >= MIN_TIMEOUT_MS && ms <= MAX_TIMEOUT_MS ? ms : DEFAULT_TIMEOUT_MS;
}

/** CP Plus: at most this many videos at once from one recorder (see live-video.js). */
export const DEFAULT_CPPLUS_MAX_STREAMS = 16;
const MAX_CPPLUS_MAX_STREAMS = 16;

/**
 * Reads the per-recorder limit on simultaneous CP Plus videos; anything that is not a whole
 * number from 1 to 16 gives the default.
 * @param {string|undefined} raw
 * @returns {number}
 */
export function readCpplusMaxStreams(raw) {
  if (!/^\d+$/.test(String(raw ?? '').trim())) return DEFAULT_CPPLUS_MAX_STREAMS;
  const n = Number(String(raw).trim());
  return n >= 1 && n <= MAX_CPPLUS_MAX_STREAMS ? n : DEFAULT_CPPLUS_MAX_STREAMS;
}

/**
 * Whether CP Plus Auto Connect video sub-links are encrypted (TLS, as proven on the real
 * recorder in E-V6). On unless the value is exactly "0", the plaintext fallback.
 * @param {string|undefined} raw
 * @returns {boolean}
 */
export const readSubLinkTls = (raw) => String(raw ?? '').trim() !== '0';

/** Seconds a sub stream nobody watches is kept running in go2rtc (media/warm-keeper.js). */
export const DEFAULT_WARM_SECS = 30;
const MAX_WARM_SECS = 300;

/**
 * Reads NVR_APP_WARM_SECS: a whole number of seconds from 0 (off) to 300; anything else gives 30.
 * @param {string|undefined} raw @returns {number}
 */
export function readWarmSecs(raw) {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return DEFAULT_WARM_SECS;
  const n = Number(text);
  return n <= MAX_WARM_SECS ? n : DEFAULT_WARM_SECS;
}

/** NVR_APP_LAB=1 turns the AI lab on; anything else (and unset) leaves it off. */
export const readLabSwitch = (raw) => String(raw ?? '').trim() === '1';

/** NVR_APP_FAST_PROBE=1: ffmpeg takes a shorter first look at ISUP and CP Plus video (see go2rtc.js). */
export const readFastProbe = (raw) => String(raw ?? '').trim() === '1';

/** A whole number from min to max, or the fallback. */
const wholeIn = (raw, min, max, fallback) => {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return n >= min && n <= max ? n : fallback;
};

/**
 * Timeline preview pictures (src/previews): off unless NVR_APP_PREVIEWS=1. One picture per
 * camera every NVR_APP_PREVIEWS_EVERY_SECS (60–3600, default 150), kept NVR_APP_PREVIEWS_DAYS
 * (1–90, default 7) and at most NVR_APP_PREVIEWS_MAX_MB (50–100000, default 2048) in
 * NVR_APP_PREVIEWS_DIR (default <data>/previews).
 * @param {Record<string, string|undefined>} env @param {string} dataDirectory
 */
export function readPreviewSettings(env, dataDirectory) {
  return {
    enabled: String(env.NVR_APP_PREVIEWS ?? '').trim() === '1',
    dir: String(env.NVR_APP_PREVIEWS_DIR ?? '').trim() || path.join(dataDirectory, 'previews'),
    everySecs: wholeIn(env.NVR_APP_PREVIEWS_EVERY_SECS, 60, 3600, 150),
    keepDays: wholeIn(env.NVR_APP_PREVIEWS_DAYS, 1, 90, 7),
    maxMb: wholeIn(env.NVR_APP_PREVIEWS_MAX_MB, 50, 100_000, 2048),
  };
}

/**
 * Recordings played from a short-lived copy (src/kept), off with NVR_APP_KEEP_RECORDINGS=0: each is
 * deleted NVR_APP_KEEP_RECORDINGS_MINS (1-120, default 15) after its last use, and all of them take at
 * most NVR_APP_KEEP_RECORDINGS_MAX_MB (500-100000, default 4096) in NVR_APP_KEEP_RECORDINGS_DIR
 * (default <data>/kept).
 * @param {Record<string, string|undefined>} env @param {string} dataDirectory
 */
export function readKeptSettings(env, dataDirectory) {
  return {
    enabled: String(env.NVR_APP_KEEP_RECORDINGS ?? '').trim() !== '0',
    dir: String(env.NVR_APP_KEEP_RECORDINGS_DIR ?? '').trim() || path.join(dataDirectory, 'kept'),
    keepMs: wholeIn(env.NVR_APP_KEEP_RECORDINGS_MINS, 1, 120, 15) * 60_000,
    maxBytes: wholeIn(env.NVR_APP_KEEP_RECORDINGS_MAX_MB, 500, 100_000, 4096) * 1024 * 1024,
  };
}

const DEFAULT_AUTOCONNECT_PORT = 7000;

/**
 * Reads the Auto Connect listener port: unset gives the default (7000), "0" disables it,
 * any other valid port is used.
 * @param {string|undefined} raw
 * @returns {number}
 */
export function readAutoConnectPort(raw) {
  if (raw === undefined || raw === '') return DEFAULT_AUTOCONNECT_PORT;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 0 && port <= 65535 ? port : DEFAULT_AUTOCONNECT_PORT;
}

/**
 * Normalises a base URL path for serving under a sub-path (e.g. behind Apache at /nvr):
 * "" when unset, otherwise a leading slash and no trailing slash ("/nvr").
 * @param {string|undefined} raw
 * @returns {string}
 */
export function readBasePath(raw) {
  const trimmed = (raw ?? '').trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  return trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
}

const dataDir = process.env.NVR_APP_DATA || path.join(ROOT_DIR, 'data');

/** This app's version, from package.json (for export certificates); '' when it cannot be read. */
export function readAppVersion(file = path.join(ROOT_DIR, 'package.json')) {
  try {
    const version = JSON.parse(readFileSync(file, 'utf8'))?.version;
    return typeof version === 'string' && /^[\w.+-]{1,40}$/.test(version) ? version : '';
  } catch {
    return '';
  }
}

/** A ws:// or wss:// address, or '' (off) for anything else. @param {string|undefined} value */
export function readWsUrl(value) {
  const text = String(value ?? '').trim();
  try {
    return ['ws:', 'wss:'].includes(new URL(text).protocol) ? text : '';
  } catch {
    return '';
  }
}

export const CONFIG = Object.freeze({
  host: process.env.NVR_APP_HOST || '127.0.0.1',
  port: Number(process.env.NVR_APP_PORT || DEFAULT_APP_PORT),
  dataDir,
  storeFile: path.join(dataDir, 'nvrs.json'),
  /** Saved camera views (layouts of tiles), next to the recorder list. */
  viewsFile: path.join(dataDir, 'views.json'),
  /** Wall tours (saved views and recorders shown in turn), next to the saved views. */
  toursFile: path.join(dataDir, 'tours.json'),
  /** Which cameras of a recorder see the same place (src/camera-angles.js). */
  cameraAnglesFile: path.join(dataDir, 'camera-angles.json'),
  go2rtcConfigFile: path.join(dataDir, 'go2rtc.yaml'),
  publicDir: path.join(ROOT_DIR, 'public'),
  go2rtcBin: process.env.GO2RTC_BIN || path.join(ROOT_DIR, 'bin', IS_WINDOWS ? 'go2rtc.exe' : 'go2rtc'),
  go2rtcApi: process.env.GO2RTC_API || DEFAULT_GO2RTC_API,
  /** Per-request NVR timeout; override with NVR_APP_TIMEOUT_MS. */
  isapiTimeoutMs: readTimeoutMs(process.env.NVR_APP_TIMEOUT_MS),
  /**
   * Auto Connect (active registration) listener port for CP Plus recorders. On by default
   * at 7000 so remote recorders can dial in; set NVR_APP_AUTOCONNECT_PORT=0 to turn it off.
   */
  autoConnectPort: readAutoConnectPort(process.env.NVR_APP_AUTOCONNECT_PORT),
  /**
   * ISUP gateway (separate service) for Hikvision recorders at other sites. Off unless both
   * the URL and its token are set. The port is only shown in the setup instructions.
   */
  isupGatewayUrl: (process.env.NVR_APP_ISUP_GATEWAY_URL || '').trim(),
  isupGatewayToken: (process.env.NVR_APP_ISUP_GATEWAY_TOKEN || '').trim(),
  isupPort: readAutoConnectPort(process.env.NVR_APP_ISUP_PORT || '7660'),
  /** Live alerts from the ISUP gateway (NVR_APP_ISUP_EVENTS=1); each recorder still opts in. */
  isupEvents: process.env.NVR_APP_ISUP_EVENTS === '1',
  /** The gateway's talk socket, e.g. ws://isup-gateway:8082; talk is off without it. */
  isupGatewayWsUrl: readWsUrl(process.env.NVR_APP_ISUP_GATEWAY_WS_URL),
  /** Per-recorder Live alerts settings and the trigger backups. */
  alertsFile: path.join(dataDir, 'live-alerts.json'),
  /** Extra host names (besides IPs and localhost) the app may be opened by. */
  allowedHosts: Object.freeze((process.env.NVR_APP_ALLOWED_HOSTS || '')
    .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean)),
  /** URL sub-path the app is served under (e.g. "/nvr" behind a reverse proxy); "" = root. */
  basePath: readBasePath(process.env.NVR_APP_BASE_PATH),
  /**
   * CP Plus live video over the recorder's private protocol instead of RTSP, for CP Plus
   * recorders on this network. Off unless NVR_APP_CPPLUS_VIDEO=1.
   */
  cpplusVideo: process.env.NVR_APP_CPPLUS_VIDEO === '1',
  /**
   * CP Plus recordings played back and saved over the private protocol (needs cpplusVideo).
   * Off unless NVR_APP_CPPLUS_PLAYBACK=1: PlayBack.General is sent without the cipher/salt
   * KVMS sends, a variant not yet tried on a real recorder (its first test needs approval).
   * Searching recordings does not need it.
   */
  cpplusPlayback: process.env.NVR_APP_CPPLUS_PLAYBACK === '1',
  /**
   * Changing CP Plus settings (src/settings-change), off unless NVR_APP_CPPLUS_WRITES=1: the
   * writes are shaped like the recorder's web page's own, but the first real write needs the
   * owner's go-ahead. Hikvision changes use ISAPI and are always offered.
   */
  cpplusWrites: process.env.NVR_APP_CPPLUS_WRITES === '1',
  /** Settings backups taken before each change and on request (src/settings-change). */
  settingsBackupsDir: path.join(dataDir, 'settings-backups'),
  /** Most CP Plus videos at once from one recorder (NVR_APP_CPPLUS_MAX_STREAMS, 1–16). */
  cpplusMaxStreams: readCpplusMaxStreams(process.env.NVR_APP_CPPLUS_MAX_STREAMS),
  /**
   * CP Plus Auto Connect video sub-links over TLS (checked against the recorder's pinned
   * certificate). On by default; NVR_APP_CPPLUS_SUBLINK_TLS=0 sends them in plaintext instead.
   */
  cpplusSubLinkTls: readSubLinkTls(process.env.NVR_APP_CPPLUS_SUBLINK_TLS),
  /** ffmpeg for CP Plus still pictures (with cpplusVideo); found on PATH unless set. */
  ffmpegBin: (process.env.NVR_APP_FFMPEG || '').trim() || 'ffmpeg',
  /** Clips recorded from live video and recordings saved as MP4 (NVR_APP_CLIPS_DIR). */
  clipsDir: (process.env.NVR_APP_CLIPS_DIR || '').trim() || path.join(dataDir, 'clips'),
  /** Longest clip recorded from live video, in seconds (NVR_APP_CLIP_MAX_SECS, 10–3600; default 600). */
  clipMaxSecs: readClipMaxSecs(process.env.NVR_APP_CLIP_MAX_SECS),
  /** Most bytes saved videos may use in all (NVR_APP_CLIPS_MAX_GB, default 20 GB). */
  clipsMaxBytes: Math.round(readClipsMaxGb(process.env.NVR_APP_CLIPS_MAX_GB) * 1024 ** 3),
  /**
   * The installer's raw command (RPC) console in Diagnostics. Off unless NVR_APP_RPC_CONSOLE=1;
   * even then CP Plus recorders only get read commands (get…/list…).
   */
  rpcConsole: process.env.NVR_APP_RPC_CONSOLE === '1',
  /**
   * "Show QR" on a page opened at localhost may offer this computer's network addresses (the app's
   * own port, which has no login). Off unless NVR_APP_PHONE_LINKS=1; see src/web/phone-links.js.
   */
  phoneLinks: process.env.NVR_APP_PHONE_LINKS === '1',
  /**
   * The AI lab (Motion lab, findings, watch station): internal only, never shown to customers.
   * Off unless NVR_APP_LAB=1; the local lab server (tools/lab/dev-server.js) turns it on for its pages.
   * Reported by /api/status; it becomes the per-organisation feature switch "ai.lab" later.
   */
  lab: readLabSwitch(process.env.NVR_APP_LAB),
  /** Seconds an unwatched sub stream stays running so a returning tile starts at once (NVR_APP_WARM_SECS, 0 = off). */
  warmSecs: readWarmSecs(process.env.NVR_APP_WARM_SECS),
  /**
   * go2rtc writes each stream it plays, with the recorder's password, into its config file. The desktop app's
   * engine turns that off (NVR_APP_STREAMS_ON_DISK=0); on by default, as it always was.
   */
  streamsOnDisk: process.env.NVR_APP_STREAMS_ON_DISK !== '0',
  /**
   * Whether recorders may be added by their address ("On this network"). A server on the internet cannot reach
   * a private network, so there the page says to use the desktop app instead (NVR_APP_LOCAL_RECORDERS=0).
   */
  localRecorders: process.env.NVR_APP_LOCAL_RECORDERS !== '0',
  /** Folder with the desktop app's installer to offer for download (src/desktop-release.js); none by default. */
  desktopDir: (process.env.NVR_APP_DESKTOP_DIR || '').trim(),
  /** Setting recorders on this network to connect to our server (src/server-link): the desktop app's engine only. */
  serverLink: process.env.NVR_APP_SERVER_LINK === '1',
  /** Searching this network for recorders (src/local-search): the desktop app's engine only. */
  localSearch: process.env.NVR_APP_LOCAL_SEARCH === '1',
  serverLinksFile: path.join(dataDir, 'server-links.json'),
  /** Shorter ffmpeg probing for ISUP and CP Plus live video (NVR_APP_FAST_PROBE=1); off by default. */
  fastProbe: readFastProbe(process.env.NVR_APP_FAST_PROBE),
  /** Bookmarks on recordings, with notes. */
  bookmarksFile: path.join(dataDir, 'bookmarks.json'),
  /** Evidence packs (zip with the video, SHA-256 and an export certificate). */
  evidenceDir: path.join(dataDir, 'evidence'),
  /** What each saved recording asked for (camera, times), for its evidence pack. */
  exportNotesDir: path.join(dataDir, 'evidence', 'export-notes'),
  /** Font for the evidence watermark (NVR_APP_WATERMARK_FONT); a common system font is looked for otherwise. */
  watermarkFont: (process.env.NVR_APP_WATERMARK_FONT || '').trim(),
  appVersion: readAppVersion(),
  /** Low-delay live video over WebRTC (NVR_APP_WEBRTC=1, see src/media/webrtc-config.js); off by default. */
  webrtc: readWebrtcSettings(process.env),
  /** Timeline preview pictures (NVR_APP_PREVIEWS=1 and its limits); off by default. */
  previews: Object.freeze(readPreviewSettings(process.env, dataDir)),
  /** Recordings played from a short-lived copy (src/kept); on unless NVR_APP_KEEP_RECORDINGS=0. */
  kept: Object.freeze(readKeptSettings(process.env, dataDir)),
});
