// Which physical recorder a backup belongs to: its serial number (or MAC address), read the same
// way the inspector reads it. Kept with every settings backup, change record and Live alerts
// backup, so an old document is never written to a different device that took over the same
// saved entry (a new address, Registration ID or a replaced box).
import { IsapiError } from '../isapi/client.js';
import { parseDeviceInfo } from '../isapi/parsers.js';

const bodyText = (res) => (Buffer.isBuffer(res?.body) ? res.body.toString('utf8') : String(res?.body ?? ''));

/** A Hikvision recorder's serial number (MAC address when it reports none). @param {{ get: Function }} client */
export async function hikvisionSerial(client) {
  const info = parseDeviceInfo(bodyText(await client.get('/ISAPI/System/deviceInfo')));
  return (info.serialNumber || info.macAddress || '').trim();
}

/** A CP Plus recorder's serial number (magicBox.getSerialNo, as the inspector reads it). @param {{ rpc: Function }} session */
export async function cpplusSerial(session) {
  const reply = await session.rpc('magicBox.getSerialNo', null);
  if (reply?.error) return '';
  return String(reply?.params?.sn ?? '').trim();
}

export const DEVICE_CHANGED_TEXT = 'This backup belongs to another recorder (the serial number differs), so it is not written to this one.';

/**
 * Refuses when a kept serial differs from the recorder's own now. Records kept before serials
 * were stored (`kept` undefined) are let through.
 * @param {string|undefined} kept @param {string} current
 */
export function checkSameDevice(kept, current) {
  if (kept === undefined || kept === null) return;
  if (kept !== current) throw new IsapiError('DEVICE_CHANGED', DEVICE_CHANGED_TEXT);
}
