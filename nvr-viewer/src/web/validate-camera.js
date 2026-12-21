// Validation for camera-management edits (one channel's IP camera settings).
import { CAMERA_PROTOCOLS } from '../drivers/cpplus-cameras.js';
import { HIKVISION_CAMERA_PROTOCOLS } from '../drivers/hikvision-cameras.js';

/** Every protocol some brand accepts; each driver checks its own list again. */
const ALL_PROTOCOLS = Object.freeze([...CAMERA_PROTOCOLS, ...HIKVISION_CAMERA_PROTOCOLS]);

const MAX_PORT = 65535;
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOSTNAME = /^(?=.{1,63}$)[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]*[A-Za-z0-9])?)*$/;
const UNSAFE = /[\x00-\x1f"\\<>]/;

/**
 * @param {unknown} body
 * @returns {{ value?: {enabled?:boolean,address?:string,port?:number,protocol?:string,username?:string,password?:string}, error?: string }}
 */
export function validateCameraPatch(body) {
  if (!body || typeof body !== 'object') return { error: 'Send the camera settings as JSON.' };
  const patch = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return { error: 'Enabled must be true or false.' };
    patch.enabled = body.enabled;
  }
  if (body.address !== undefined) {
    const address = String(body.address).trim();
    if (!IPV4.test(address) && !(HOSTNAME.test(address) && /[A-Za-z]/.test(address))) {
      return { error: 'Camera address must be an IPv4 address (e.g. 192.168.1.64) or a host name.' };
    }
    patch.address = address;
  }
  if (body.port !== undefined) {
    const port = Number(body.port);
    if (!Number.isInteger(port) || port < 1 || port > MAX_PORT) return { error: 'Camera port must be 1–65535.' };
    patch.port = port;
  }
  if (body.protocol !== undefined) {
    if (!ALL_PROTOCOLS.includes(body.protocol)) return { error: `Protocol must be one of: ${ALL_PROTOCOLS.join(', ')}.` };
    patch.protocol = body.protocol;
  }
  if (body.username !== undefined) {
    const username = String(body.username).trim();
    if (!username || username.length > 31 || UNSAFE.test(username)) return { error: 'Camera user name: 1–31 characters, no quotes or angle brackets.' };
    patch.username = username;
  }
  if (body.password !== undefined && body.password !== '') {
    const password = String(body.password);
    if (password.length > 64 || /[\x00-\x1f]/.test(password)) return { error: 'Camera password: up to 64 characters.' };
    patch.password = password;
  }
  if (!Object.keys(patch).length) return { error: 'Nothing to change.' };
  return { value: patch };
}
