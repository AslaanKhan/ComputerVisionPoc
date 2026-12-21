import { IsapiError } from '../isapi/client.js';
import { isValidStreamId } from '../isapi/parsers.js';
import {
  buildDahuaCameras, parseCameraStates, parseChannelTitles, parseDahuaDeviceInfo, parseDahuaMac,
  parseDahuaStorage, parseDahuaTime, parseEncode, parseKeyValues, parseRemoteDevices,
} from './dahua-parsers.js';
import { isSoft, optional, requireJpeg, splitStreamId } from './shared.js';
import { DEVICE_KIND, inputCountFrom, withDeviceKind } from './device-kind.js';

const config = (name) => `/cgi-bin/configManager.cgi?action=getConfig&name=${name}`;
const PATHS = Object.freeze({
  systemInfo: '/cgi-bin/magicBox.cgi?action=getSystemInfo',
  version: '/cgi-bin/magicBox.cgi?action=getSoftwareVersion',
  deviceType: '/cgi-bin/magicBox.cgi?action=getDeviceType',
  titles: config('ChannelTitle'),
  encode: config('Encode'),
  remote: config('RemoteDevice'),
  network: config('Network'),
  ntp: config('NTP'),
  cameraState: '/cgi-bin/api/LogicDeviceManager/getCameraState',
  storage: '/cgi-bin/storageDevice.cgi?action=getDeviceAllInfo',
  time: '/cgi-bin/global.cgi?action=getCurrentTime',
  snapshot: (channel) => `/cgi-bin/snapshot.cgi?channel=${channel}`,
  videoInputs: '/cgi-bin/devVideoInput.cgi?action=getCollect',
  productDefinition: '/cgi-bin/magicBox.cgi?action=getProductDefinition',
  machineName: '/cgi-bin/magicBox.cgi?action=getMachineName',
});
const ALL_CHANNELS = -1;

const raw = (body) => body;
const keyValueObject = (body) => Object.fromEntries(parseKeyValues(body));

async function deviceInfo(client) {
  const systemInfo = (await client.get(PATHS.systemInfo)).body;
  const version = await optional(client, PATHS.version, raw, null);
  const type = await optional(client, PATHS.deviceType, raw, null);
  let info;
  try {
    info = withDeviceKind(parseDahuaDeviceInfo(systemInfo, version, type));
  } catch {
    throw new IsapiError('BAD_RESPONSE');
  }
  if (info.deviceKind !== DEVICE_KIND.CAMERA) return info;
  // A camera's own name is its machine name; the recorder-style "Platform <model>" means nothing here.
  const machine = await optional(client, PATHS.machineName, keyValueObject, null);
  return Object.freeze({ ...info, deviceName: String(machine?.name ?? '') });
}

const softNull = (err) => { if (isSoft(err)) return null; throw err; };

/** A camera's own video input count ("result=1", or its product definition), else 1. */
async function ownInputCount(client) {
  for (const path of [PATHS.videoInputs, PATHS.productDefinition]) {
    const count = inputCountFrom(await optional(client, path, keyValueObject, null));
    if (count) return count;
  }
  return 1;
}

/**
 * A single camera has no remote-device list or camera states; its own video inputs are its
 * cameras. Only called when those recorder lists are missing, and returns null unless the
 * model clearly names a camera, so recorders (including analog DVRs) keep the recorder path.
 * @param {object} client @param {{ titles: Map<number,string>, encode: Map<number,object> }} parts
 * @returns {Promise<import('../isapi/parsers.js').Camera[]|null>}
 */
async function ownInputs(client, { titles, encode }) {
  const device = await deviceInfo(client).catch(softNull);
  if (device?.deviceKind !== DEVICE_KIND.CAMERA) return null;
  const count = await ownInputCount(client);
  const upTo = (map) => new Map([...map].filter(([ch]) => ch <= count));
  const named = count === 1 && !titles.get(1) && device.deviceName ? new Map(titles).set(1, device.deviceName) : titles;
  // The camera itself answered, so its video inputs are online.
  const states = new Map(Array.from({ length: count }, (_, i) => [i + 1, true]));
  return buildDahuaCameras({ titles: upTo(named), encode: upTo(encode), remote: new Map(), states });
}

/** Connection state per channel, from the newer JSON API; null when the NVR lacks it. */
async function cameraStates(client) {
  try {
    const res = await client.postJson(PATHS.cameraState, { uniqueChannels: [ALL_CHANNELS] });
    return parseCameraStates(res.body);
  } catch (err) {
    if (err instanceof IsapiError && !isSoft(err)) throw err; // wrong password or NVR down
    return null; // not offered, or not readable
  }
}

/**
 * Dahua-platform recorders and single IP cameras (Dahua, CP Plus, Amcrest and other OEMs): CGI API over HTTP(S).
 */
export const dahuaDriver = Object.freeze({
  id: 'dahua',
  label: 'Dahua / CP Plus',

  testConnection: deviceInfo,

  /** One cheap request that proves the NVR answers and accepts the login. */
  ping: async (client) => { await client.get(PATHS.systemInfo); },

  /** Lists cameras one request at a time (see client queue). */
  async listCameras(client) {
    const titles = await optional(client, PATHS.titles, parseChannelTitles, new Map());
    const encode = await optional(client, PATHS.encode, parseEncode, new Map());
    const remote = await optional(client, PATHS.remote, parseRemoteDevices, new Map());
    const states = await cameraStates(client);
    if (!remote.size && states === null) {
      const own = await ownInputs(client, { titles, encode });
      if (own) return own;
    }
    const cameras = buildDahuaCameras({ titles, encode, remote, states });
    if (!cameras.length) {
      throw new IsapiError('NOT_FOUND', "The recorder answered but listed no cameras. Check that this user is allowed to view cameras.");
    }
    return cameras;
  },

  async getOverview(client) {
    const device = await deviceInfo(client).catch(softNull);
    const mac = await optional(client, PATHS.network, parseDahuaMac, '');
    const disks = await optional(client, PATHS.storage, parseDahuaStorage, null);
    const ntp = await optional(client, PATHS.ntp, raw, null);
    const time = await optional(client, PATHS.time, (body) => parseDahuaTime(body, ntp), null);
    return Object.freeze({ device: device && Object.freeze({ ...device, macAddress: mac }), disks, time });
  },

  /** Dahua snapshots are per channel; both stream ids of a camera give the same picture. */
  async getSnapshot(client, streamId, { signal } = {}) {
    if (!isValidStreamId(streamId)) throw new IsapiError('NOT_FOUND', 'Invalid stream id.');
    const { cameraNo } = splitStreamId(streamId);
    try {
      return requireJpeg(await client.get(PATHS.snapshot(cameraNo), { signal }));
    } catch (err) {
      // Some OEM firmware (seen on CP Plus) answers every snapshot request with 400.
      if (err instanceof IsapiError && err.status === 400) {
        throw new IsapiError('NOT_FOUND', "This recorder doesn't give still pictures. Watch it with live video instead.", 400);
      }
      throw err;
    }
  },

  /** "101" -> channel 1 main (subtype 0), "102" -> channel 1 sub (subtype 1). */
  rtspPath(streamId) {
    const { cameraNo, streamType } = splitStreamId(streamId);
    return `/cam/realmonitor?channel=${cameraNo}&subtype=${Math.max(0, streamType - 1)}`;
  },
});

