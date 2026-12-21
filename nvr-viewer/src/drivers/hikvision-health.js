// Hikvision recorder health and camera settings, read only: plain ISAPI GETs (over ISUP through
// the gateway's passthrough). One request at a time; a part the recorder does not offer is shown
// as "not available on this recorder", and when the recorder stops answering the rest is not asked.
import { IsapiError } from '../isapi/client.js';
import { parseStreamingChannels } from '../isapi/parsers.js';
import { parseStorage } from '../isapi/system-parsers.js';
import {
  parseDeviceStatus, parseImageChannel, parseMotionDetection, parseNetworkInterfaces, parseOverlays,
  parseRecordTracks, parseUsers, parseWorkingStatus,
} from '../isapi/health-parsers.js';

export const NOT_AVAILABLE = 'Not available on this recorder.';
const NOT_ALLOWED = 'This recorder does not let this user read it.';
const UNREADABLE = 'The recorder answered in a form this app does not read yet.';
/** Failures that mean the recorder is not answering at all: stop asking it. */
const STOP_CODES = new Set(['UNREACHABLE', 'TIMEOUT', 'AUTH_FAILED', 'CANCELLED']);
/** HTTP answers that mean "this firmware has no such page". */
const MISSING_STATUSES = new Set([400, 404, 405, 501]);

/**
 * @typedef {{ available: true, data: unknown } | { available: false, reason: string }} Section
 * @typedef {{ name: string, path: string, parse: (xml: string|Buffer) => unknown }} SectionSpec
 */

/** Why a section could not be shown, in plain words. @param {unknown} err @returns {string} */
function reasonFor(err) {
  if (!(err instanceof IsapiError)) return UNREADABLE;
  if (err.code === 'NOT_FOUND' || MISSING_STATUSES.has(err.status)) return NOT_AVAILABLE;
  if (err.code === 'FORBIDDEN') return NOT_ALLOWED;
  return `Could not be read: ${err.message}`;
}

/**
 * Reads each section in turn. If the very first request finds the recorder unreachable, that
 * error is thrown (the page shows it); later ones mark the rest as not read.
 * @param {{ get: Function }} client @param {SectionSpec[]} specs @param {{ signal?: AbortSignal }} [opts]
 * @returns {Promise<Record<string, Section>>}
 */
export async function readSections(client, specs, { signal } = {}) {
  const out = {};
  let stopped = null;
  for (const [index, spec] of specs.entries()) {
    if (stopped) { out[spec.name] = Object.freeze({ available: false, reason: `Not read: ${stopped}` }); continue; }
    try {
      const res = await client.get(spec.path, { signal });
      out[spec.name] = Object.freeze({ available: true, data: spec.parse(res.body) });
    } catch (err) {
      const stop = err instanceof IsapiError && STOP_CODES.has(err.code);
      if (stop && index === 0) throw err;
      if (stop) stopped = err.message;
      out[spec.name] = Object.freeze({ available: false, reason: stop ? `Not read: ${err.message}` : reasonFor(err) });
    }
  }
  return Object.freeze(out);
}

/** Recorder-wide parts: health first, then the settings that hold for every camera. */
const HEALTH_SPECS = Object.freeze([
  { name: 'recording', path: '/ISAPI/System/workingstatus', parse: parseWorkingStatus },
  { name: 'disks', path: '/ISAPI/ContentMgmt/Storage', parse: parseStorage },
  { name: 'system', path: '/ISAPI/System/status', parse: parseDeviceStatus },
  { name: 'recordSchedules', path: '/ISAPI/ContentMgmt/record/tracks', parse: parseRecordTracks },
  { name: 'users', path: '/ISAPI/Security/users', parse: parseUsers },
  { name: 'network', path: '/ISAPI/System/Network/interfaces', parse: parseNetworkInterfaces },
]);

/**
 * Recording on/off per camera, disks, CPU and temperature, record schedules, users (names and
 * levels) and network ports.
 * @param {{ get: Function }} client @param {{ signal?: AbortSignal }} [opts]
 */
export async function readHikvisionHealth(client, opts = {}) {
  return { vendor: 'hikvision', sections: await readSections(client, HEALTH_SPECS, opts) };
}

/** The camera's own two streams from the recorder's stream list. */
const encodingOf = (cameraNo) => (xml) => {
  const streams = parseStreamingChannels(xml);
  const pick = (type) => streams.find((s) => s.id === `${cameraNo}0${type}`) ?? null;
  return Object.freeze({ main: pick(1), sub: pick(2) });
};

/**
 * One camera's motion detection, picture, on-screen text and encoding.
 * @param {{ get: Function }} client @param {number} cameraNo @param {{ signal?: AbortSignal }} [opts]
 */
export async function readHikvisionCameraSettings(client, cameraNo, opts = {}) {
  const n = Number(cameraNo);
  const specs = [
    { name: 'encoding', path: '/ISAPI/ContentMgmt/StreamingProxy/channels', parse: encodingOf(n) },
    { name: 'motion', path: `/ISAPI/System/Video/inputs/channels/${n}/motionDetection`, parse: parseMotionDetection },
    { name: 'image', path: `/ISAPI/Image/channels/${n}`, parse: parseImageChannel },
    { name: 'overlays', path: `/ISAPI/System/Video/inputs/channels/${n}/overlays`, parse: parseOverlays },
  ];
  return { vendor: 'hikvision', cameraNo: n, sections: await readSections(client, specs, opts) };
}
