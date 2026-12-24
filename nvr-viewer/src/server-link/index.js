// "Watch from anywhere" (the desktop app's engine only, NVR_APP_SERVER_LINK=1): sets a recorder on this
// network to connect to our server. The recorder's settings from before are kept (encrypted) before
// anything is changed, checked after, and can be put back.
import { readFile, rename } from 'node:fs/promises';
import { IsapiError } from '../isapi/client.js';
import { writeJsonAtomic } from '../repos/json-file.js';
import { cpplusLink } from './cpplus-link.js';
import { hikvisionLink } from './hikvision-link.js';

const LINKS = Object.freeze({ cpplus: cpplusLink, hikvision: hikvisionLink });
const PLACE = 'server-links';
const HOST_RE = /^(?=.{1,128}$)[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/;
const DEVICE_ID_RE = /^[A-Za-z0-9_-]{1,32}$/;
const KEY_RE = /^[\x21-\x7e]{8,32}$/;

/**
 * The settings kept from before each change, by recorder. A file that no longer opens (Windows lost the
 * key) is moved aside, never deleted, so the rest of the app goes on without it.
 * @param {string} file @param {import('../crypto/json-seal.js').JsonSeal} seal @param {{ warn: Function }} logger
 */
function createKept(file, seal, logger) {
  let queue = Promise.resolve();
  const read = async () => {
    let raw;
    try {
      raw = await readFile(file, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') return {};
      throw err;
    }
    try {
      return JSON.parse(seal.open(JSON.parse(raw).kept, PLACE));
    } catch (err) {
      logger.warn(`The recorders' earlier connection settings can no longer be read, so their file was put aside: ${err.message}`);
      await rename(file, `${file}.unreadable-${Date.now()}`).catch(() => undefined);
      return {};
    }
  };
  const change = (edit) => {
    const next = queue.then(async () => { await writeJsonAtomic(file, { kept: seal.seal(JSON.stringify(edit(await read())), PLACE) }, { pretty: false, dirMode: 0o700 }); });
    queue = next.catch(() => undefined);
    return next;
  };
  return Object.freeze({
    get: async (id) => (await read())[id] ?? null,
    put: (id, entry) => change((all) => ({ ...all, [id]: entry })),
    drop: (id) => change(({ [id]: _gone, ...rest }) => rest),
  });
}

/** @param {unknown} body @param {string} kind @returns {{ address: string, port: number, deviceId: string, key?: string }} */
function checkedTarget(body, kind) {
  const to = { address: String(body?.address ?? '').trim(), port: body?.port, deviceId: String(body?.deviceId ?? ''), ...(kind === 'isup' ? { key: String(body?.key ?? '') } : {}) };
  const bad = !HOST_RE.test(to.address) ? 'the server address' : !(Number.isInteger(to.port) && to.port >= 1 && to.port <= 65535) ? 'the port'
    : !DEVICE_ID_RE.test(to.deviceId) ? 'the Recorder ID' : kind === 'isup' && !KEY_RE.test(to.key) ? 'the ISUP key' : '';
  if (bad) throw new IsapiError('VALIDATION', `Check ${bad}.`);
  return Object.freeze(to);
}

/**
 * @param {{ service: { settingsClient: Function }, serialOf?: (nvr: object) => Promise<string>, file: string, seal: import('../crypto/json-seal.js').JsonSeal,
 *   logger?: { info: Function, warn: Function }, now?: () => number }} deps
 *   serialOf: the recorder's own serial number, which says whether it is still the same one
 */
export function createServerLink({ service, file, seal, serialOf = async () => '', logger = { info() {}, warn() {} }, now = Date.now }) {
  const kept = createKept(file, seal, logger);
  const busy = new Set();

  async function open(nvr) {
    if (!nvr.host) throw new IsapiError('NOT_SUPPORTED', 'Only a recorder on this network can be connected from here.');
    if (nvr.deviceKind === 'camera') throw new IsapiError('NOT_SUPPORTED', "A single camera can't be connected this way yet. Add the recorder it is connected to.");
    const { brand, client } = await service.settingsClient(nvr);
    if (!LINKS[brand]) throw new IsapiError('NOT_SUPPORTED', 'This is for Hikvision and CP Plus recorders. For a CP Plus one, choose the brand "CP Plus (recorder protocol)" under Edit recorder.');
    return LINKS[brand](client);
  }

  async function oneAtATime(nvr, task) {
    if (busy.has(nvr.id)) throw new IsapiError('BUSY', 'This recorder is being changed already. Wait a moment.');
    busy.add(nvr.id);
    try { return await task(); } finally { busy.delete(nvr.id); }
  }

  /** Sends the first way the recorder takes; only a refused form is followed by the next. @returns the way it took, and whether it must restart to use it */
  async function writeOneOf(link, nvr, document, [to, ...rest]) {
    const changed = link.withServer(document, to);
    try {
      const reply = await link.write(changed);
      return { set: to, needsRestart: reply?.needsRestart === true };
    } catch (err) {
      const isRefused = err?.code === 'REJECTED';
      logger.warn(`${nvr.name || nvr.id}: did not take the settings to connect to the server (${link.kind}, ${err?.code ?? err?.name}): ${err?.message}${isRefused && link.refusalForLog ? ` ${await link.refusalForLog(changed, document, err)}` : ''}`);
      if (!isRefused || !rest.length) throw err;
      return writeOneOf(link, nvr, document, rest);
    }
  }

  const view = async (link, nvr, document) => {
    const before = await kept.get(nvr.id);
    return Object.freeze({ kind: link.kind, ...(await link.describe(document)), before: before ? { ...before.shown, at: before.at, needsRestart: before.needsRestart === true } : null });
  };

  return Object.freeze({
    /** What the recorder is connected to now. Changes nothing. */
    async read(nvr) {
      const link = await open(nvr);
      const document = await link.read();
      const supported = await link.check(document).then(() => true, (err) => { if (err?.code === 'NOT_SUPPORTED') return false; throw err; });
      return Object.freeze({ ...(await view(link, nvr, document)), supported });
    },

    /** Connects it to the server in `body`, keeping what was set before. */
    connect: (nvr, body) => oneAtATime(nvr, async () => {
      const link = await open(nvr);
      const to = checkedTarget(body, link.kind);
      const document = await link.read();
      await link.check(document);
      const ways = await (link.waysTo?.(to) ?? [to]);
      link.withServer(document, ways[0]); // a form this app can't fill in is found out before anything is kept
      // A second try must not take our own settings for the ones from before.
      if (!(await kept.get(nvr.id))) await kept.put(nvr.id, { at: now(), kind: link.kind, serial: await serialOf(nvr), document, shown: (await link.describe(document)).now });
      const { set, needsRestart } = await writeOneOf(link, nvr, document, ways);
      if (needsRestart) await kept.put(nvr.id, { ...(await kept.get(nvr.id)), needsRestart });
      const after = await link.read();
      if (!link.isSet(after, set)) throw new IsapiError('NOT_APPLIED', "The recorder took the change but still shows its old settings. Nothing else was done; you can put it back.");
      logger.info(`${nvr.name || nvr.id}: set to connect to the server (${link.kind})${needsRestart ? ', once it has restarted' : ''}.`);
      return { ...(await view(link, nvr, after)), needsRestart };
    }),

    /** Puts back the settings from before. */
    putBack: (nvr) => oneAtATime(nvr, async () => {
      const before = await kept.get(nvr.id);
      if (!before) throw new IsapiError('NOT_FOUND', 'There are no earlier settings kept for this recorder.');
      const link = await open(nvr);
      // The entry may have been given another address: one recorder's settings never go to another.
      if (before.serial && (await serialOf(nvr)) !== before.serial) throw new IsapiError('NOT_SAME', 'Another recorder answers at this address, so nothing was changed. Enter the address of the recorder that was connected, then try again.');
      // Never changed (a user without the right to change settings, say): nothing to write, and it would refuse this too.
      const current = await link.read();
      const isUnchanged = link.isSame(current, before.document);
      const reply = isUnchanged ? null : await link.restore(before.document);
      const after = isUnchanged ? current : await link.read();
      if (!link.isSame(after, before.document)) throw new IsapiError('NOT_APPLIED', 'The recorder did not take its earlier settings back. They are still kept, so you can try again.');
      await kept.drop(nvr.id);
      logger.info(`${nvr.name || nvr.id}: its earlier connection settings are back.`);
      return { ...(await view(link, nvr, after)), wasChanged: !isUnchanged, needsRestart: reply?.needsRestart === true };
    }),

    /** Restarts the recorder, for one that uses new settings only then. It does not record meanwhile. */
    restart: (nvr) => oneAtATime(nvr, async () => {
      const link = await open(nvr);
      if (!link.restart) throw new IsapiError('NOT_SUPPORTED', "This recorder can't be restarted from here. Restart it on its own screen or page.");
      await link.restart();
      const before = await kept.get(nvr.id);
      if (before?.needsRestart) await kept.put(nvr.id, { ...before, needsRestart: false });
      logger.info(`${nvr.name || nvr.id}: told to restart.`);
      return Object.freeze({ restarting: true });
    }),

    /** Whether earlier settings are kept for it. @param {string} id @returns {Promise<boolean>} */
    hasKept: async (id) => (await kept.get(id)) !== null,

    /** A removed recorder's kept settings go with it. */
    forget: (id) => kept.drop(id),
  });
}
