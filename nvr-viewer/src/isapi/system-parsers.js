import { parseXml, positiveNumber, text, toArray } from './parsers.js';

const BYTES_PER_MB = 1024 * 1024;
/** Disk states that mean recording works. Everything else (unformatted, error, smartFailed...) needs attention. */
const HEALTHY_DISK_STATES = new Set(['ok', 'idle', 'sleeping']);

/**
 * @typedef {object} Disk
 * @property {string} id
 * @property {string} name
 * @property {string} type       e.g. SATA, eSATA
 * @property {string} status     raw NVR state, e.g. ok, unformatted, error
 * @property {boolean} healthy
 * @property {number|null} capacityBytes
 * @property {number|null} freeBytes
 * @property {string} property   RW, RO or Redundancy
 */

const megabytes = (value) => {
  const mb = positiveNumber(value);
  return mb === null ? null : mb * BYTES_PER_MB;
};

/**
 * Recording disks from GET /ISAPI/ContentMgmt/Storage.
 * @param {string|Buffer} xml
 * @returns {Disk[]}
 */
export function parseStorage(xml) {
  const storage = parseXml(xml).storage;
  if (!storage || typeof storage !== 'object') throw new Error('Response is not an ISAPI storage document');
  return toArray(storage.hddList?.hdd).map((hdd) => {
    const status = text(hdd.status);
    return Object.freeze({
      id: text(hdd.id),
      name: text(hdd.hddName),
      type: text(hdd.hddType),
      status,
      healthy: HEALTHY_DISK_STATES.has(status.toLowerCase()),
      capacityBytes: megabytes(hdd.capacity),
      freeBytes: megabytes(hdd.freeSpace),
      property: text(hdd.property),
    });
  });
}

/**
 * The NVR clock from GET /ISAPI/System/time.
 * @param {string|Buffer} xml
 * @returns {{ mode: string, localTime: string, epochMs: number|null, timeZone: string }}
 */
export function parseDeviceTime(xml) {
  const time = parseXml(xml).Time;
  if (!time || typeof time !== 'object') throw new Error('Response is not an ISAPI Time document');
  const localTime = text(time.localTime);
  const epochMs = Date.parse(localTime);
  return Object.freeze({
    mode: text(time.timeMode),
    localTime,
    epochMs: Number.isFinite(epochMs) ? epochMs : null,
    timeZone: text(time.timeZone),
  });
}
