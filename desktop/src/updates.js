// Newer versions of the app: our server says which one it offers (the same installer people download from the
// website). It is fetched over the app's own, pinned connection and run once the app has closed. Its version,
// size and SHA-256 must be signed with our release key, which is not on the server: someone who takes over the
// server still cannot put a program on people's PCs.
//
// When it is installed is the person's choice (MODES): 'close' downloads by itself and installs when they close
// the app; 'night' also does so at night, when nobody has used the PC for a while (for screens that never
// close); 'ask' only says there is one. Nothing ever closes the app while somebody is using it.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { hasSecurityFix, notesBetween, signedNotes } from './release-notes.js';
import { isSigned } from './release-signature.js';
import { isNewer } from './versions.js';

export { isNewer };
export const MODES = Object.freeze(['close', 'night', 'ask']);
const DEFAULT_MODE = 'close';
const FIRST_CHECK_MS = 60_000;
const CHECK_MS = 6 * 60 * 60_000;
const NIGHT_LOOK_MS = 10 * 60_000;
const MAX_BYTES = 1024 * 1024 * 1024;
const VERSION_RE = /^\d{1,5}\.\d{1,5}\.\d{1,5}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
/** What the installer (NSIS, made by electron-builder) takes: an update, without questions … */
const QUIET_ARGS = Object.freeze(['--updated', '/S']);
/** … and opening the app after. */
export const INSTALLER_ARGS = Object.freeze([...QUIET_ARGS, '--force-run']);

/** A release as the server describes it, or null when it is not a usable one. */
function releaseFrom(data) {
  const { version, size, sha256, signature, notes, notesSignature } = data ?? {};
  const isGood = VERSION_RE.test(String(version)) && Number.isInteger(size) && size > 0 && size <= MAX_BYTES && SHA256_RE.test(String(sha256));
  return isGood ? Object.freeze({ version, size, sha256, signature, notes, notesSignature }) : null;
}

async function sha256Of(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

const inMemory = () => { const kept = new Map(); return { get: (k) => kept.get(k), set: (k, v) => kept.set(k, v) }; };

/**
 * @param {{ server: { call: Function, download: Function }, version: string, publicKey: string, dir: string, quit: () => void,
 *   memory?: { get: Function, set: Function }, isNight?: () => boolean,
 *   onFound?: (found: { version: string, stage: 'available'|'ready', hasSecurityFix: boolean }) => void,
 *   logger?: { info: Function, warn: Function }, now?: () => number }} deps
 *   publicKey: our release key's public half (PEM); dir: where installers are kept until they ran;
 *   quit: closes the app (atExit() then gives the installer); memory: the choice, and the last version tried;
 *   isNight: it is night and nobody has touched this PC for a while
 */
export function createUpdates({ server, version, publicKey, dir, quit, memory = inMemory(), isNight = () => false,
  onFound = () => {}, logger = { info() {}, warn() {} }, now = Date.now }) {
  let state = Object.freeze({ stage: 'none', checkedAt: null });
  let release = null;
  let notes = [];
  let working = null;
  let installer = null; // { file, version, sha256 }: downloaded and checked
  let isWanted = false; // now, and open again after
  let told = '';
  const timers = [];
  const set = (next) => { state = Object.freeze({ checkedAt: state.checkedAt, ...next }); return state; };
  const mode = () => (MODES.includes(memory.get('updateMode')) ? memory.get('updateMode') : DEFAULT_MODE);
  /** A version that was run before and yet is not the one running now: not tried again by itself. */
  const notInstalled = () => { const tried = memory.get('updateTried'); return tried && isNewer(tried, version) ? tried : null; };
  if (memory.get('updateTried') && !notInstalled()) memory.set('updateTried', undefined);

  const about = () => ({ version: release.version, notes, hasSecurityFix: hasSecurityFix(notes) });
  const tell = (stage) => {
    if (told === release.version) return;
    told = release.version;
    onFound({ version: release.version, stage, hasSecurityFix: hasSecurityFix(notes) });
  };
  const isByItself = () => mode() !== 'ask' && notInstalled() !== release?.version;

  async function check() {
    if (state.stage === 'downloading') return state;
    const got = await server.call('GET', '/api/desktop-app');
    if (got.status !== 200) return state; // signed out, or a server that offers none
    const offered = releaseFrom(got.json?.data);
    const newer = offered && isNewer(offered.version, version) ? offered : null;
    release = newer && isSigned(newer, publicKey) ? newer : null;
    if (newer && !release) logger.warn(`Version ${newer.version} is offered without our signature, so it is ignored.`);
    if (!release) { installer = null; return set({ stage: 'none', checkedAt: now() }); }
    notes = notesBetween(signedNotes(release, publicKey), version, release.version);
    if (installer?.sha256 === release.sha256) return set({ stage: 'ready', ...about(), checkedAt: now() });
    installer = null;
    set({ stage: 'available', ...about(), checkedAt: now() });
    if (isByItself()) download(); else tell('available');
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
      set({ stage: 'downloading', ...about(), percent: Math.floor((had / size) * 100) });
      done(null, chunk);
    } });
    await pipeline(await server.download('/api/desktop-app/download'), checked, createWriteStream(file));
    if (had !== size || hash.digest('hex') !== sha256) {
      await rm(file, { force: true });
      throw new Error('the file is not the one our server described, so it was deleted');
    }
    return file;
  }

  /** Fetches the offered version; then it is ready, and installed at once when that was asked for. */
  function download() {
    const wanted = release;
    set({ stage: 'downloading', ...about(), percent: 0 });
    working ??= fetchInstaller(wanted).then((file) => {
      installer = Object.freeze({ file, version: wanted.version, sha256: wanted.sha256 });
      logger.info(`Update ${wanted.version}: downloaded and checked.`);
      set({ stage: 'ready', ...about() });
      if (isWanted) quit(); else tell('ready');
    }).catch((err) => {
      logger.warn(`Update ${wanted.version}: ${err.message}`);
      release = null;
      isWanted = false;
      set({ stage: 'failed', error: `${err.message}. Try again.` });
    }).finally(() => { working = null; });
  }

  /** "Install and restart": answers at once; the app closes by itself when the file is here. */
  async function install() {
    if (!release && !working) await check();
    if (!release) return state;
    isWanted = true;
    if (installer) quit(); else if (!working) download();
    return state;
  }

  /**
   * What to run now that the app has closed, or null. The file is checked once more: it may have waited for hours.
   * @returns {Promise<{ file: string, args: readonly string[] }|null>}
   */
  async function atExit() {
    const isDue = isWanted || (mode() !== 'ask' && notInstalled() !== installer?.version);
    if (!installer || !isDue) return null;
    const { file, version: next, sha256 } = installer;
    if (await sha256Of(file).catch(() => null) !== sha256) { logger.warn(`Update ${next}: the file changed after it was checked, so it is not run.`); return null; }
    memory.set('updateTried', next);
    logger.info(`Update ${next}: installing.`);
    return Object.freeze({ file, args: isWanted ? INSTALLER_ARGS : QUIET_ARGS });
  }

  const quietly = () => check().catch(() => undefined);
  const every = (ms, fn) => { const timer = setInterval(fn, ms); timer.unref?.(); timers.push(timer); };
  /** At night, on a PC nobody is using: installed, and opened again as it was. */
  const nightLook = () => {
    if (mode() !== 'night' || state.stage !== 'ready' || notInstalled() === installer?.version || !isNight()) return;
    isWanted = true;
    quit();
  };
  return Object.freeze({
    /** Where it stands: the stage, the notes of what is offered, the choice, and a version that did not install. */
    state: () => Object.freeze({ ...state, mode: mode(), notInstalled: notInstalled() }),
    check: async () => { await check(); return { ...state, mode: mode(), notInstalled: notInstalled() }; },
    install: async () => { await install(); return { ...state, mode: mode(), notInstalled: notInstalled() }; },
    /** @param {string} next one of MODES */
    setMode(next) {
      if (!MODES.includes(next)) throw new TypeError('unknown update mode');
      memory.set('updateMode', next);
      if (state.stage === 'available' && isByItself()) download();
    },
    nightLook,
    /** Looks a minute after the start and then a few times a day. */
    start() {
      const first = setTimeout(quietly, FIRST_CHECK_MS);
      first.unref?.();
      timers.push(first);
      every(CHECK_MS, quietly);
      every(NIGHT_LOOK_MS, nightLook);
      // Installers of earlier updates have done their work.
      readdir(dir).then((names) => (names.length ? rm(dir, { recursive: true, force: true }) : undefined)).catch(() => undefined);
    },
    stop() { timers.splice(0).forEach((timer) => { clearTimeout(timer); clearInterval(timer); }); },
    atExit,
    /** The download under way, for tests. */
    settled: () => working ?? Promise.resolve(),
  });
}
