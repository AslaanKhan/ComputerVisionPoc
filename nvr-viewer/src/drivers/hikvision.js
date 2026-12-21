import { IsapiError } from '../isapi/client.js';
import {
  buildCameras, isValidStreamId, parseDeviceInfo, parseInputProxyChannels,
  parseInputProxyStatus, parseStreamingChannels,
} from '../isapi/parsers.js';
import { parseDeviceTime, parseStorage } from '../isapi/system-parsers.js';
import { fetchParsed, isSoft, optional, requireJpeg } from './shared.js';
import { DEVICE_KIND, withDeviceKind } from './device-kind.js';
import { hikvisionConfig } from './hikvision-config.js';

const PATHS = Object.freeze({
  deviceInfo: '/ISAPI/System/deviceInfo',
  inputs: '/ISAPI/ContentMgmt/InputProxy/channels',
  inputStatus: '/ISAPI/ContentMgmt/InputProxy/channels/status',
  proxyStreams: '/ISAPI/ContentMgmt/StreamingProxy/channels',
  localStreams: '/ISAPI/Streaming/channels',
  storage: '/ISAPI/ContentMgmt/Storage',
  time: '/ISAPI/System/time',
});

const readDevice = async (client) => withDeviceKind(await fetchParsed(client, PATHS.deviceInfo, parseDeviceInfo));

/**
 * A single camera has no recorder channel lists; its own streams (101/102, 201/202 on
 * multi-sensor models) are its cameras, named after the device. Only called when the
 * recorder lists are missing, and returns null for anything that is not clearly a camera
 * (e.g. an analog DVR), so recorders keep the recorder path.
 * @param {object} client @param {ReturnType<typeof parseStreamingChannels>} streams
 * @returns {Promise<import('../isapi/parsers.js').Camera[]|null>}
 */
async function ownInputs(client, streams) {
  const device = withDeviceKind(await optional(client, PATHS.deviceInfo, parseDeviceInfo, null));
  if (device?.deviceKind !== DEVICE_KIND.CAMERA) return null;
  const numbers = streams.length ? [...new Set(streams.map((s) => s.cameraNo))] : [1];
  const single = numbers.length === 1;
  const inputs = numbers.map((cameraNo) => ({
    cameraNo, name: single ? device.deviceName : '', ipAddress: '', protocol: '', port: null,
  }));
  // The camera itself answered, so its video inputs are online.
  const statuses = new Map(numbers.map((no) => [no, true]));
  return buildCameras({ inputs, statuses, streams });
}

/**
 * Hikvision-platform recorders and single IP cameras (Hikvision, Prama, HiLook and other OEMs): ISAPI over HTTP.
 */
export const hikvisionDriver = Object.freeze({
  id: 'hikvision',
  label: 'Hikvision / Prama',

  /** Rename, settings (name, time/NTP) and camera management: see hikvision-config.js. */
  ...hikvisionConfig,

  /** @param {object} client */
  testConnection: readDevice,

  /** One cheap request that proves the NVR answers and accepts the login. */
  ping: async (client) => { await client.get(PATHS.deviceInfo); },

  /** Lists cameras one request at a time (see client queue). */
  async listCameras(client) {
    const inputs = await optional(client, PATHS.inputs, parseInputProxyChannels, []);
    const statuses = await optional(client, PATHS.inputStatus, parseInputProxyStatus, new Map());
    const proxyStreams = await optional(client, PATHS.proxyStreams, parseStreamingChannels, []);
    const streams = proxyStreams.length
      ? proxyStreams
      : await optional(client, PATHS.localStreams, parseStreamingChannels, []);
    if (!inputs.length && !proxyStreams.length) {
      const own = await ownInputs(client, streams);
      if (own) return own;
    }
    if (!inputs.length && !streams.length) {
      throw new IsapiError('NOT_FOUND', "The recorder answered but listed no cameras. Check that this user is allowed to view cameras.");
    }
    return buildCameras({ inputs, statuses, streams });
  },

  /** Device info, recording disks and clock; parts the NVR does not offer are null. */
  async getOverview(client) {
    const device = withDeviceKind(await optional(client, PATHS.deviceInfo, parseDeviceInfo, null));
    const disks = await optional(client, PATHS.storage, parseStorage, null);
    const time = await optional(client, PATHS.time, parseDeviceTime, null);
    return Object.freeze({ device, disks, time });
  },

  /**
   * Falls back to the StreamingProxy path, which some NVRs need for IP channels.
   * @param {object} client @param {string} streamId @param {{ signal?: AbortSignal }} [opts]
   */
  async getSnapshot(client, streamId, { signal } = {}) {
    if (!isValidStreamId(streamId)) throw new IsapiError('NOT_FOUND', 'Invalid stream id.');
    try {
      return requireJpeg(await client.get(`${PATHS.localStreams}/${streamId}/picture`, { signal }));
    } catch (err) {
      if (!isSoft(err)) throw err;
      return requireJpeg(await client.get(`${PATHS.proxyStreams}/${streamId}/picture`, { signal }));
    }
  },

  /** @param {string} streamId @returns {string} */
  rtspPath: (streamId) => `/Streaming/Channels/${streamId}`,
});
