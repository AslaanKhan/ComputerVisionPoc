// CP Plus / Dahua private-protocol driver (SDK port, default 25001). Unlike the HTTP
// drivers it works over a stateful CpplusSession (see src/cpplus/), so it can reach a
// recorder over its outbound Auto Connect channel behind CGNAT, where CGI/RTSP cannot.
import { IsapiError } from '../isapi/client.js';
import { isValidStreamId } from '../isapi/parsers.js';
import { isSoft, splitStreamId } from './shared.js';
import { readCameraConfigs, updateCameraConfig } from './cpplus-cameras.js';
import { secureCall } from '../cpplus/secure.js';
import { searchCameras } from './cpplus-discovery.js';
import { isOwnInputsDevice, listOwnInputs } from './cpplus-own-inputs.js';
import { withDeviceKind } from './device-kind.js';
import { audioOf } from './dahua-parsers.js';
import { NOT_OBSERVED_CODE, NOT_OBSERVED_REASON } from './observed-commands.js';
import { isReadOnlyRpc } from './rpc-read-only.js';

/** @typedef {import('../cpplus/session.js').CpplusSession} CpplusSession */

const CONNECTED = 'connected';
const EMPTY = 'empty';

/** @param {CpplusSession} session @param {string} method @param {object|null} [params] @param {object} [extra] */
const rpcParams = async (session, method, params = null, extra = {}) => {
  const message = await session.rpc(method, params, extra);
  if (message.error) {
    // The recorder's own error stays attached (code + message) so callers can tell "no such method".
    throw Object.assign(new IsapiError('BAD_RESPONSE', `${method}: ${message.error.message || message.error.code}`), { rpcError: message.error });
  }
  return message.params ?? {};
};

/** No parameters when the recorder refused the call; a lost or silent recorder still throws. */
const emptyIfRefused = (err) => {
  if (isSoft(err)) return {};
  throw err;
};

/** Writes a configManager config and throws if the recorder rejects it. */
const setConfig = async (session, name, table) => {
  const reply = await session.rpc('configManager.setConfig', { name, table });
  if (reply.error || reply.result === false) {
    throw new IsapiError('BAD_RESPONSE', `The recorder rejected the change${reply.error ? `: ${reply.error.message || reply.error.code}` : ''}.`);
  }
};

/**
 * Device summary in the shape the inspector expects.
 * @param {CpplusSession} session
 * @returns {Promise<object>}
 */
async function deviceInfo(session) {
  const [serial, type, software, machine] = await Promise.all([
    rpcParams(session, 'magicBox.getSerialNo').catch(() => ({})),
    rpcParams(session, 'magicBox.getDeviceType').catch(() => ({})),
    rpcParams(session, 'magicBox.getSoftwareVersion').catch(() => ({})),
    rpcParams(session, 'magicBox.getMachineName').catch(() => ({})),
  ]);
  const model = type.type ?? '';
  const version = software.version ?? {};
  const kind = /NVR|UNR/i.test(model) ? 'NVR' : /DVR|XVR|HCVR|UVR/i.test(model) ? 'DVR' : '';
  return withDeviceKind({
    deviceName: machine.name ?? '',
    model,
    serialNumber: serial.sn ?? '',
    firmwareVersion: version.Version ?? '',
    firmwareReleasedDate: version.BuildDate ? `build ${version.BuildDate}` : '',
    macAddress: '',
    deviceType: kind,
  });
}

/** @param {unknown} table @returns {string[]} channel titles indexed by 0-based channel */
function titlesFrom(table) {
  if (!Array.isArray(table)) return [];
  return table.map((row) => (row && typeof row.Name === 'string' ? row.Name : ''));
}

/**
 * Dahua-platform recorders over the private protocol. The `client` here is a CpplusSession.
 */
export const cpplusDriver = Object.freeze({
  id: 'cpplus',
  label: 'CP Plus / Dahua (private protocol)',

  testConnection: deviceInfo,

  /** One cheap request that proves the session answers. */
  ping: async (session) => { await rpcParams(session, 'magicBox.getHardwareVersion'); },

  /**
   * Lists cameras (excluding channels with no camera assigned).
   * @param {CpplusSession} session
   */
  async listCameras(session) {
    // Without an answer the list would be made up (16 cameras, no names) and kept as the recorder's own:
    // only a refusal is worked around here; a recorder that stopped answering fails the list.
    let silent = null;
    const remote = await rpcParams(session, 'configManager.getConfig', { name: 'RemoteChannel' })
      .catch((err) => { if (!isSoft(err)) silent = err; return {}; });
    const channelCount = Array.isArray(remote.table) ? remote.table.length : 16;
    const channels = Array.from({ length: channelCount }, (_, i) => i);
    let stateError = null;
    const stateResp = await rpcParams(session, 'LogicDeviceManager.getCameraState', { uniqueChannels: channels })
      .catch((err) => { stateError = err; return {}; });
    // Recorder path first; only a rejected call on a device that is clearly not a recorder
    // (method missing, or a camera model) switches to the device's own video inputs.
    if (stateError && await isOwnInputsDevice(session, stateError.rpcError)) return listOwnInputs(session);
    if (silent) throw silent;
    const states = Array.isArray(stateResp.states) ? stateResp.states : [];
    const titleResp = await rpcParams(session, 'configManager.getConfig', { name: 'ChannelTitle' }).catch(emptyIfRefused);
    const titles = titlesFrom(titleResp.table);
    const encodeResp = await rpcParams(session, 'configManager.getConfig', { name: 'Encode' }).catch(() => ({}));
    const encode = Array.isArray(encodeResp.table) ? encodeResp.table : [];
    // Which streams carry sound: "AudioEnable" with the codec under "Audio.Compression", per format.
    const soundOf = (ch, format) => audioOf({
      AudioEnable: encode[ch]?.[format]?.[0]?.AudioEnable, Compression: encode[ch]?.[format]?.[0]?.Audio?.Compression,
    });

    const byChannel = new Map(states.map((s) => [s.channel, String(s.connectionState ?? '').toLowerCase()]));
    const present = (byChannel.size ? [...byChannel.keys()] : channels).filter((ch) => byChannel.get(ch) !== EMPTY).sort((a, b) => a - b);

    const cameras = present.map((ch) => {
      const cameraNo = ch + 1;
      const conn = byChannel.get(ch);
      return Object.freeze({
        cameraNo,
        name: titles[ch] || `Camera ${cameraNo}`,
        ipAddress: '',
        protocol: '',
        port: null,
        online: conn === undefined ? null : conn === CONNECTED,
        main: Object.freeze({ id: String(cameraNo * 100 + 1), audio: soundOf(ch, 'MainFormat') }),
        sub: Object.freeze({ id: String(cameraNo * 100 + 2), audio: soundOf(ch, 'ExtraFormat') }),
      });
    });
    if (!cameras.length) {
      throw new IsapiError('NOT_FOUND', "The recorder answered but listed no cameras. Check that this user is allowed to view cameras.");
    }
    return cameras;
  },

  /** Recorder details for the inspector. Disks/time are left null (not read over this protocol yet). */
  async getOverview(session) {
    const device = await deviceInfo(session).catch(() => null);
    return Object.freeze({ device, disks: null, time: null });
  },

  /** Each channel's IP camera settings (address, port, protocol, user), passwords excluded. */
  getCameraConfigs: (session) => readCameraConfigs(session),

  /** Asks the recorder to search its LAN for IP cameras. */
  searchCameras: (session) => searchCameras(session),

  /** Saves one channel's IP camera settings (1-based channel). */
  setCameraConfig: (session, channel, patch) => updateCameraConfig(session, channel, patch),

  /** This driver can rename channels (configManager ChannelTitle). */
  supportsRename: true,

  /**
   * Runs a JSON-RPC read over the session (debug console). Returns the full reply. Only reads
   * (rpc-read-only.js) are sent: a change is refused like any CP Plus write that was never observed.
   * With `secure`, params are sent encrypted (sec* methods) and the reply is decrypted.
   * @param {CpplusSession} session @param {string} method @param {object|null} [params] @param {{secure?: boolean}} [opts]
   */
  async rawRpc(session, method, params, { secure = false } = {}) {
    if (!isReadOnlyRpc(method)) throw new IsapiError(NOT_OBSERVED_CODE, NOT_OBSERVED_REASON);
    return secure ? secureCall(session, method, params ?? null) : session.rpc(method, params ?? null);
  },

  /**
   * Renames one channel (1-based) via configManager setConfig on the ChannelTitle table.
   * The whole table is read, one Name changed, and the table written back.
   * @param {CpplusSession} session @param {number} cameraNo @param {string} name
   */
  async renameCamera(session, cameraNo, name) {
    const cfg = await rpcParams(session, 'configManager.getConfig', { name: 'ChannelTitle' });
    const table = Array.isArray(cfg.table) ? cfg.table.map((row) => ({ ...row })) : [];
    const index = cameraNo - 1;
    if (index < 0 || index >= table.length) {
      throw new IsapiError('NOT_FOUND', 'That channel does not exist on this recorder.');
    }
    table[index] = { ...table[index], Name: name };
    await setConfig(session, 'ChannelTitle', table);
  },

  /** This driver can read and write recorder settings (device name, time/NTP). */
  supportsSettings: true,

  /**
   * Reads editable recorder settings (device name and time/NTP).
   * @param {CpplusSession} session
   */
  async getSettings(session) {
    const [general, ntp] = await Promise.all([
      rpcParams(session, 'configManager.getConfig', { name: 'General' }).catch(() => ({})),
      rpcParams(session, 'configManager.getConfig', { name: 'NTP' }).catch(() => ({})),
    ]);
    const g = general.table ?? {};
    const n = ntp.table ?? {};
    return Object.freeze({
      deviceName: g.MachineName ?? '',
      ntp: Object.freeze({
        enable: Boolean(n.Enable),
        address: n.Address ?? '',
        port: n.Port ?? 123,
        updatePeriod: n.UpdatePeriod ?? 60,
        timeZoneDesc: n.TimeZoneDesc ?? '',
      }),
    });
  },

  /**
   * Applies changed settings (device name and/or NTP). Only the given fields are written.
   * @param {CpplusSession} session @param {{ deviceName?: string, ntp?: object }} patch
   */
  async setSettings(session, patch) {
    const applied = [];
    if (typeof patch.deviceName === 'string') {
      const cur = await rpcParams(session, 'configManager.getConfig', { name: 'General' });
      await setConfig(session, 'General', { ...(cur.table ?? {}), MachineName: patch.deviceName });
      applied.push('deviceName');
    }
    if (patch.ntp && typeof patch.ntp === 'object') {
      const cur = await rpcParams(session, 'configManager.getConfig', { name: 'NTP' });
      const table = { ...(cur.table ?? {}) };
      const { enable, address, port, updatePeriod } = patch.ntp;
      if (enable !== undefined) table.Enable = Boolean(enable);
      if (address !== undefined) table.Address = String(address);
      if (port !== undefined) table.Port = Number(port);
      if (updatePeriod !== undefined) table.UpdatePeriod = Number(updatePeriod);
      await setConfig(session, 'NTP', table);
      applied.push('ntp');
    }
    return { applied };
  },

  /** No JPEG snapshot over the private protocol; live video goes through RTSP/go2rtc. */
  async getSnapshot() {
    throw new IsapiError('NOT_FOUND', "This recorder doesn't give still pictures. Watch it with live video instead.");
  },

  /** "101" -> channel 1 main (subtype 0), "102" -> channel 1 sub (subtype 1). Same as Dahua RTSP. */
  rtspPath(streamId) {
    if (!isValidStreamId(streamId)) throw new IsapiError('NOT_FOUND', 'Invalid stream id.');
    const { cameraNo, streamType } = splitStreamId(streamId);
    return `/cam/realmonitor?channel=${cameraNo}&subtype=${Math.max(0, streamType - 1)}`;
  },
});
