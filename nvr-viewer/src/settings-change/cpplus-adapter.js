// CP Plus side of a settings change: configManager.getConfig with the parameters the web page
// used, one field changed, and the whole table written back exactly as the web page wrote it
// (`configManager.setConfig { name, table, options: [] [, channel] }`, or for motion detection
// `configManager.setChannelConfig { name, table: [entry], channels: [ch], options: [] }`).
import { IsapiError } from '../isapi/client.js';

/** @typedef {import('./fields.js').Field} Field */

/** Value at `path` inside a table (undefined when a step is missing). */
export function getPath(table, path) {
  return path.reduce((node, key) => (node !== null && typeof node === 'object' ? node[key] : undefined), table);
}

/**
 * A copy of `table` with the value at `path` replaced. The step must exist and keep its type,
 * so a change never adds fields the recorder did not send.
 */
export function setPath(table, path, value) {
  const current = getPath(table, path);
  if (current === undefined) throw new IsapiError('NOT_FOUND', 'This recorder does not have that setting.');
  if (typeof current !== typeof value) throw new IsapiError('BAD_RESPONSE', 'The recorder keeps this setting in another form; it is not changed.');
  const copy = structuredClone(table);
  const parent = getPath(copy, path.slice(0, -1));
  parent[path.at(-1)] = value;
  return copy;
}

const channelOf = (cameraNo) => cameraNo - 1;

/** getConfig parameters, in the order the web page sent them. */
function readParams(loc, cameraNo) {
  const params = { name: loc.table, onlyLocal: loc.onlyLocal ?? false };
  if (loc.channel === 'camera') params.channel = channelOf(cameraNo);
  else if (typeof loc.channel === 'number') params.channel = loc.channel;
  return params;
}

/** setConfig / setChannelConfig parameters, in the order the web page sent them. */
function writeCall(loc, cameraNo, table) {
  const ch = channelOf(cameraNo);
  if (loc.write === 'setChannelConfig') {
    return ['configManager.setChannelConfig', { name: loc.table, table: [table[ch]], channels: [ch], options: [] }];
  }
  const params = { name: loc.table, table, options: [] };
  if (loc.channel === 'camera') params.channel = ch;
  return ['configManager.setConfig', params];
}

/** Turns an rpc answer into the table, or the recorder's refusal into an error. */
function tableFrom(reply, what) {
  if (reply?.error || reply?.result === false) throw new IsapiError('BAD_RESPONSE', `The recorder refused to read ${what}.`);
  const table = reply?.params?.table;
  if (table === undefined || table === null) throw new IsapiError('BAD_RESPONSE', `The recorder sent no ${what}.`);
  return table;
}

/**
 * @param {{ rpc: Function }} session
 */
export function cpplusAdapter(session) {
  return Object.freeze({
    brand: 'cpplus',
    /** @param {Field} field @param {number} cameraNo */
    async read(field, cameraNo = 0) {
      const loc = field.cpplus;
      return tableFrom(await session.rpc('configManager.getConfig', readParams(loc, cameraNo)), loc.table);
    },
    valueOf(field, cameraNo, table) {
      return getPath(table, field.cpplus.path(channelOf(cameraNo), table));
    },
    withValue(field, cameraNo, table, value) {
      return setPath(table, field.cpplus.path(channelOf(cameraNo), table), value);
    },
    /** @param {Field} field @param {number} cameraNo @param {unknown} table */
    async write(field, cameraNo, table) {
      const [method, params] = writeCall(field.cpplus, cameraNo, table);
      const reply = await session.rpc(method, params);
      if (reply?.error || reply?.result === false) {
        throw new IsapiError('REJECTED', `The recorder refused the change${reply.error?.message ? `: ${reply.error.message}` : ''}.`);
      }
      return reply?.params?.options ?? null;
    },
    same: (a, b) => JSON.stringify(a) === JSON.stringify(b),
  });
}

/** Tables kept by a whole-settings backup (recorder-wide, then per channel). */
export const CPPLUS_BACKUP_TABLES = Object.freeze({
  recorder: Object.freeze([
    { table: 'General' }, { table: 'StorageGroup' }, { table: 'HardDisk' }, { table: 'Record' }, { table: 'RecordMode' },
    { table: 'Email' }, { table: 'ChannelTitle', onlyLocal: true }, { table: 'VideoWidget' }, { table: 'MotionDetect', channel: -1, write: 'setChannelConfig' },
    { table: 'DDNS', network: true }, { table: 'DVRIP', network: true }, { table: 'Network', network: true },
  ]),
  camera: Object.freeze([{ table: 'VideoColor', channel: 'camera' }, { table: 'VideoInOptions', channel: 'camera' }, { table: 'Encode', onlyLocal: true, channel: 'camera' }]),
});

/**
 * Motion detection is written back one channel at a time, as the web page does. A failure part
 * way says how many cameras were written (the error keeps its code, so a broken link stays one).
 */
async function writeEachChannel(adapter, field, cameraNos, table) {
  for (const [i, n] of cameraNos.entries()) {
    try {
      await adapter.write(field, n, table);
    } catch (err) {
      if (i === 0) throw err;
      throw new IsapiError(err?.code ?? 'UNREACHABLE', `Written for ${i} of ${cameraNos.length} cameras, then: ${err.message}`);
    }
  }
}

/**
 * The items of a whole-settings backup: read and write of one table each. Motion detection is
 * written back one channel at a time, as the web page does.
 * @param {{ rpc: Function }} session @param {number[]} cameraNos
 */
export function cpplusBackupItems(session, cameraNos) {
  const adapter = cpplusAdapter(session);
  const asField = (loc) => ({ cpplus: { ...loc, path: () => [] } });
  const items = CPPLUS_BACKUP_TABLES.recorder.flatMap((loc) => {
    const field = asField(loc);
    if (loc.write === 'setChannelConfig') {
      return [{ key: loc.table, network: false, read: () => adapter.read(field, 1), write: (table) => writeEachChannel(adapter, field, cameraNos, table) }];
    }
    return [{ key: loc.table, network: Boolean(loc.network), read: () => adapter.read(field, 1), write: (table) => adapter.write(field, 1, table) }];
  });
  for (const n of cameraNos) {
    for (const loc of CPPLUS_BACKUP_TABLES.camera) {
      const field = asField(loc);
      items.push({ key: `${loc.table}:${n}`, network: false, read: () => adapter.read(field, n), write: (table) => adapter.write(field, n, table) });
    }
  }
  return { items, same: adapter.same };
}
