import { XMLParser } from 'fast-xml-parser';

/**
 * @typedef {object} DeviceInfo
 * @property {string} deviceName
 * @property {string} model
 * @property {string} serialNumber
 * @property {string} firmwareVersion
 * @property {string} firmwareReleasedDate
 * @property {string} macAddress
 * @property {string} deviceType
 */
/**
 * @typedef {object} StreamInfo
 * @property {string} id         ISAPI streaming id, e.g. "101" (camera 1, main stream)
 * @property {string} codec
 * @property {number|null} width
 * @property {number|null} height
 * @property {number|null} fps
 * @property {number|null} bitrateKbps  CBR rate or VBR upper cap
 * @property {string} bitrateMode       "CBR", "VBR" or ""
 */
/**
 * @typedef {object} Camera
 * @property {number} cameraNo
 * @property {string} name
 * @property {string} ipAddress
 * @property {string} protocol      how the NVR talks to the camera, e.g. HIKVISION or ONVIF
 * @property {number|null} port     camera management port
 * @property {boolean|null} online  null when the NVR does not report status
 * @property {StreamInfo} main
 * @property {StreamInfo} sub
 */

const MAIN_STREAM = 1;
const SUB_STREAM = 2;
const STREAM_ID_RE = /^\d{3,5}$/;

const parser = new XMLParser({
  ignoreAttributes: true,
  removeNSPrefix: true,
  parseTagValue: false,
  trimValues: true,
});

export const toArray = (value) => (value == null ? [] : Array.isArray(value) ? value : [value]);
export const text = (value) => (value == null || typeof value === 'object' ? '' : String(value));
export const positiveNumber = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};

/**
 * @param {string|Buffer} xml
 * @returns {Record<string, any>}
 */
export function parseXml(xml) {
  return parser.parse(Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml));
}

/**
 * @param {string|Buffer} xml  body of GET /ISAPI/System/deviceInfo
 * @returns {DeviceInfo}
 */
export function parseDeviceInfo(xml) {
  const info = parseXml(xml).DeviceInfo;
  if (!info || typeof info !== 'object') throw new Error('Response is not an ISAPI DeviceInfo document');
  return Object.freeze({
    deviceName: text(info.deviceName),
    model: text(info.model),
    serialNumber: text(info.serialNumber),
    firmwareVersion: text(info.firmwareVersion),
    firmwareReleasedDate: text(info.firmwareReleasedDate),
    macAddress: text(info.macAddress),
    deviceType: text(info.deviceType),
  });
}

/**
 * Parses a StreamingChannelList (from /ISAPI/Streaming/channels or
 * /ISAPI/ContentMgmt/StreamingProxy/channels).
 * @param {string|Buffer} xml
 * @returns {Array<StreamInfo & { cameraNo: number, streamType: number, name: string }>}
 */
export function parseStreamingChannels(xml) {
  const channels = toArray(parseXml(xml).StreamingChannelList?.StreamingChannel);
  return channels
    .map((ch) => {
      const id = text(ch.id);
      const video = ch.Video && typeof ch.Video === 'object' ? ch.Video : {};
      const sound = ch.Audio && typeof ch.Audio === 'object' ? ch.Audio : {};
      const audio = text(sound.enabled).toLowerCase() === 'true' ? (text(sound.audioCompressionType) || 'audio') : '';
      const frameRate = positiveNumber(video.maxFrameRate);
      const bitrateMode = text(video.videoQualityControlType).toUpperCase();
      const bitrateKbps = positiveNumber(bitrateMode === 'CBR' ? video.constantBitRate : video.vbrUpperCap);
      return Object.freeze({
        id,
        cameraNo: Math.floor(Number(id) / 100),
        streamType: Number(id) % 100,
        name: text(ch.channelName),
        codec: text(video.videoCodecType),
        width: positiveNumber(video.videoResolutionWidth),
        height: positiveNumber(video.videoResolutionHeight),
        fps: frameRate === null ? null : frameRate / 100,
        bitrateKbps,
        bitrateMode,
        audio, // the sound codec when the stream carries sound, else ''
      });
    })
    .filter((s) => STREAM_ID_RE.test(s.id) && s.cameraNo > 0);
}

/**
 * Parses the NVR's list of connected IP cameras (/ISAPI/ContentMgmt/InputProxy/channels).
 * @param {string|Buffer} xml
 * The camera's own login name is deliberately not read.
 * @returns {Array<{ cameraNo: number, name: string, ipAddress: string, protocol: string, port: number|null }>}
 */
export function parseInputProxyChannels(xml) {
  const channels = toArray(parseXml(xml).InputProxyChannelList?.InputProxyChannel);
  return channels
    .map((ch) => {
      const source = ch.sourceInputPortDescriptor ?? {};
      return Object.freeze({
        cameraNo: Number(text(ch.id)),
        name: text(ch.name),
        ipAddress: text(source.ipAddress),
        protocol: text(source.proxyProtocol),
        port: positiveNumber(source.managePortNo),
      });
    })
    .filter((ch) => Number.isInteger(ch.cameraNo) && ch.cameraNo > 0);
}

/**
 * Parses /ISAPI/ContentMgmt/InputProxy/channels/status into cameraNo -> online.
 * @param {string|Buffer} xml
 * @returns {Map<number, boolean>}
 */
export function parseInputProxyStatus(xml) {
  const items = toArray(parseXml(xml).InputProxyChannelStatusList?.InputProxyChannelStatus);
  return new Map(
    items
      .map((s) => [Number(text(s.id)), text(s.online).toLowerCase() === 'true'])
      .filter(([no]) => Number.isInteger(no) && no > 0),
  );
}

const pickStream = ({ id, codec, width, height, fps, bitrateKbps, bitrateMode, audio = '' }) =>
  Object.freeze({ id, codec, width, height, fps, bitrateKbps, bitrateMode, audio });
const fallbackStream = (cameraNo, streamType) => Object.freeze({
  id: String(cameraNo * 100 + streamType), codec: '', width: null, height: null, fps: null, bitrateKbps: null, bitrateMode: '', audio: '',
});

function groupStreams(streams) {
  return streams.reduce((byCamera, s) => {
    if (s.streamType !== MAIN_STREAM && s.streamType !== SUB_STREAM) return byCamera;
    const key = s.streamType === MAIN_STREAM ? 'main' : 'sub';
    const entry = { ...(byCamera.get(s.cameraNo) ?? {}), [key]: pickStream(s), name: s.name };
    return new Map(byCamera).set(s.cameraNo, entry);
  }, new Map());
}

/**
 * Merges camera inputs, online status and stream details into one camera list.
 * Missing stream details fall back to the standard ids (camera N -> N01 main, N02 sub).
 * @param {{ inputs?: ReturnType<typeof parseInputProxyChannels>, statuses?: Map<number, boolean>,
 *           streams?: ReturnType<typeof parseStreamingChannels> }} parts
 * @returns {Camera[]}
 */
export function buildCameras({ inputs = [], statuses = new Map(), streams = [] }) {
  const byCamera = groupStreams(streams);
  const numbers = inputs.length ? inputs.map((i) => i.cameraNo) : [...byCamera.keys()];
  return [...new Set(numbers)]
    .sort((a, b) => a - b)
    .map((cameraNo) => {
      const input = inputs.find((i) => i.cameraNo === cameraNo);
      const found = byCamera.get(cameraNo) ?? {};
      return Object.freeze({
        cameraNo,
        name: input?.name || found.name || `Camera ${cameraNo}`,
        ipAddress: input?.ipAddress ?? '',
        protocol: input?.protocol ?? '',
        port: input?.port ?? null,
        online: statuses.has(cameraNo) ? statuses.get(cameraNo) : null,
        main: found.main ?? fallbackStream(cameraNo, MAIN_STREAM),
        sub: found.sub ?? fallbackStream(cameraNo, SUB_STREAM),
      });
    });
}

/**
 * @param {string} id
 * @returns {boolean}
 */
export function isValidStreamId(id) {
  return STREAM_ID_RE.test(String(id));
}
