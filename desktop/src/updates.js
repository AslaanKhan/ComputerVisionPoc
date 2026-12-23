// Newer versions of the app: our server says which one it offers (the same installer people download from the
// website). It is fetched over the app's own, pinned connection, only when the person asks for it, and run
// once the app has closed. Its version, size and SHA-256 must be signed with our release key, which is not
// on the server: someone who takes over the server still cannot put a program on people's PCs.
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { isSigned } from './release-signature.js';

const FIRST_CHECK_MS = 60_000;
const CHECK_MS = 6 * 60 * 60_000;
const MAX_BYTES = 1024 * 1024 * 1024;
const VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
/** What the installer (NSIS, made by electron-builder) takes: an update, without questions, opening the app after. */
export const INSTALLER_ARGS = Object.freeze(['--updated', '/S', '--force-run']);

/** Whether `a` is a later version than `b`. @param {string} a @param {string} b */
export function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const at = x.findIndex((n, i) => n !== y[i]);
  return at !== -1 && x[at] > y[at];
}

/** A release as the server describes it, or null when it is not a usable one. */
function releaseFrom(data) {
  const { version, size, sha256, signature } = data ?? {};
  const isGood = VERSION_RE.test(String(version)) && Number.isInteger(size) && size > 0 && size <= MAX_BYTES && SHA256_RE.test(String(sha256));
  return isGood ? Object.freeze({ version, size, sha256, signature }) : null;
}

/**
 * @param {{ server: { call: Function, download: Function }, version: string, publicKey: string, dir: string, quit: () => void,
 *   onFound?: (version: string) => void, logger?: { info: Function, warn: Function }, now?: () => number }} deps
 *   publicKey: our release key's public half (PEM); dir: where installers are kept until they ran; quit: closes the app (afterExit() then gives the installer)
 */
export function createUpdates({ server, version, publicKey, dir, quit, onFound = () => {}, logger = { info() {}, warn() {} }, now = Date.now }) {
  let state = Object.freeze({ stage: 'none', checkedAt: null });
  let release = null;
  let working = null;
  let installer = null;
  let told = '';
  let timer = null;
  const set = (next) => { state = Object.freeze({ checkedAt: state.checkedAt, ...next }); return state; };

  async function check() {
    if (state.stage === 'downloading') return state;
    const got = await server.call('GET', '/api/desktop-app');
    if (got.status !== 200) return state; // signed out, or a server that offers none
    const offered = releaseFrom(got.json?.data);
    const newer = offered && isNewer(offered.version, version) ? offered : null;
    release = newer && isSigned(newer, publicKey) ? newer : null;
    if (newer && !release) logger.warn(`Version ${newer.version} is offered without our signature, so it is ignored.`);
    set(release ? { stage: 'available', version: release.version, checkedAt: now() } : { stage: 'none', checkedAt: now() });
    if (release && told !== release.version) { told = release.version; onFound(release.version); }
    return state;
  }

  async function fetchInstaller({ version: wanted, size, sha256 }) {
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `NVR-Viewer-Setup-${wanted}.exe`);
    const hash = createHash('sha256');
    let had = 0;
    const checked = new Transform({ transform(chunk, _enc, done) {
      had += chunk.length;
      if (had > size) { done(new Error('the file is larger than it should be')); return; }
      hash.update(chunk);
      set({ stage: 'downloading', version: wanted, percent: Math.floor((had / size) * 100) });
      done(null, chunk);
    } });
    await pipeline(await server.download('/api/desktop-app/download'), checked, createWriteStream(file));
    if (had !== size || hash.digest('hex') !== sha256) {
      await rm(file, { force: true });
      throw new Error('the file is not the one our server described, so it was deleted');
    }
    return file;
  }

  /** Starts the download and answers at once; the app closes by itself when it is ready. */
  async function install() {
    if (working) return state;
    if (!release) await check();
    if (!release) return state;
    const wanted = release;
    set({ stage: 'downloading', version: wanted.version, percent: 0 });
    working = fetchInstaller(wanted).then((file) => {
      installer = file;
      logger.info(`Update ${wanted.version}: downloaded and checked; installing.`);
      quit();
    }).catch((err) => {
      logger.warn(`Update ${wanted.version}: ${err.message}`);
      release = null;
      set({ stage: 'failed', error: `${err.message}. Try again.` });
    }).finally(() => { working = null; });
    return state;
  }

  const quietly = () => check().catch(() => undefined);
  return Object.freeze({
    state: () => state,
    check,
    install,
    /** Looks a minute after the start and then a few times a day. */
    start() {
      timer = setTimeout(() => { quietly(); timer = setInterval(quietly, CHECK_MS); timer.unref?.(); }, FIRST_CHECK_MS);
      timer.unref?.();
      // Installers of earlier updates have done their work.
      readdir(dir).then((names) => (names.length ? rm(dir, { recursive: true, force: true }) : undefined)).catch(() => undefined);
    },
    stop() { clearTimeout(timer); clearInterval(timer); },
    /** The installer to run once the app has closed, or null. */
    afterExit: () => installer,
    /** The download under way, for tests. */
    settled: () => working ?? Promise.resolve(),
  });
}
