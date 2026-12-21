// CP Plus recorder health from what is already PROVEN on the private-protocol link: the camera
// states (the same reads the camera list uses) and the recorder's own log of the last day
// (temperature, disk and restart entries; log.* as in events/cpplus-log.js). Disks, recording
// state and settings are not read: their commands come with the KVMS capture.
import { cpplusDriver } from './cpplus.js';
import { cpplusEvents } from '../events/search.js';

export const COMING_AFTER_CAPTURE = 'Coming after the KVMS capture: this app sends a CP Plus recorder only commands seen from its own app.';
const DAY_SECS = 86400;
/** The log is read a little past "now", in case the recorder's clock runs ahead of this server's. */
const AHEAD_SECS = 3600;

/** This server's wall-clock time as clock seconds (recordings/clock.js), the recorder's clock in practice. */
export const clockNow = (now = new Date()) => Date.UTC(
  now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), now.getSeconds(),
) / 1000;

const later = Object.freeze({ available: false, reason: COMING_AFTER_CAPTURE });

/** Runs one read; a failure becomes a section that says why. */
async function section(read) {
  try {
    return Object.freeze({ available: true, data: await read() });
  } catch (err) {
    return Object.freeze({ available: false, reason: `Could not be read: ${err.message}` });
  }
}

/**
 * @param {{ rpc: Function }} session @param {{ now?: Date }} [opts]
 * @returns {Promise<{ vendor: 'cpplus', sections: Record<string, object> }>}
 */
export async function readCpplusHealth(session, { now = new Date() } = {}) {
  const cameras = await section(async () => (await cpplusDriver.listCameras(session))
    .map((c) => Object.freeze({ cameraNo: c.cameraNo, name: c.name, online: c.online })));
  const to = clockNow(now) + AHEAD_SECS;
  const log = await section(async () => {
    const found = await cpplusEvents(session, { from: to - AHEAD_SECS - DAY_SECS, to, filter: 'recorder', cameraNos: null });
    return { events: found.events, truncated: found.truncated };
  });
  return {
    vendor: 'cpplus',
    sections: Object.freeze({
      cameras, recorderLog: log, recording: later, disks: later, system: later, recordSchedules: later, users: later, network: later,
    }),
  };
}
