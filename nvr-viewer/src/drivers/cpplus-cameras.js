// Camera management for CP Plus / Dahua recorders: which IP camera feeds each channel.
// Uses the encrypted LogicDeviceManager.secGetCameraAll / secSetCamera pair, the same calls
// the recorder's own web page makes. Camera passwords are never returned to the browser;
// on save the recorder's stored password is kept unless a new one is typed.
import { IsapiError } from '../isapi/client.js';
import { secureRpc } from '../cpplus/secure.js';

/** Protocols offered for editing; the camera's current one is always kept as an option too. */
export const CAMERA_PROTOCOLS = Object.freeze(['Onvif', 'CPPLUS']);

const UNSET_MACS = new Set(['00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']);
const isMasked = (pw) => typeof pw !== 'string' || pw === '' || /^\*+$/.test(pw);
const isLinkLocal = (ip) => /^169\.254\./.test(ip);
const isPlaceholder = (ip) => !ip || ip === '0.0.0.0' || /\.0$/.test(ip);

/**
 * Problems worth pointing out for one camera, given every camera on the recorder.
 * @param {object} view  a cameraView() result @param {object[]} all @returns {string[]}
 */
export function findIssues(view, all) {
  if (!view.enabled) return [];
  const issues = [];
  if (isLinkLocal(view.address)) {
    issues.push('Self-assigned address (169.254.x.x): the camera never got an IP from the network. Give it a fixed IP on the recorder\'s LAN.');
  } else if (isPlaceholder(view.address)) {
    issues.push('No real camera address is set.');
  }
  const clash = all.filter((o) => o.enabled && o.channel !== view.channel && o.address && o.address === view.address);
  if (clash.length) issues.push(`Same address as channel ${clash.map((o) => o.channel).join(', ')}.`);
  if (view.online === false && !issues.length) issues.push('The recorder cannot reach this camera. Check power, cable and its IP address.');
  return issues;
}

/**
 * Browser-safe view of one camera (no password).
 * @param {object} cam  one entry of secGetCameraAll's `camera` list @param {Map<number,string>} states
 */
export function cameraView(cam, states = new Map()) {
  const info = cam.DeviceInfo ?? {};
  const ch = Number(cam.UniqueChannel);
  const conn = states.get(ch);
  return {
    channel: ch + 1,
    deviceId: String(cam.DeviceID ?? ''),
    enabled: Boolean(cam.Enable) && info.Enable !== false,
    model: String(info.Name ?? ''),
    address: String(info.Address ?? ''),
    port: Number(info.Port) || null,
    protocol: String(info.ProtocolType ?? ''),
    username: String(info.UserName ?? ''),
    mac: UNSET_MACS.has(String(info.Mac ?? '').toLowerCase()) ? '' : String(info.Mac ?? ''),
    online: conn === undefined ? null : conn === 'connected',
    passwordStored: !isMasked(info.Password),
  };
}

/**
 * New camera object with the edit applied; the original is untouched. The stored password is
 * kept unless `patch.password` is a non-empty string.
 * @param {object} cam @param {{enabled?:boolean,address?:string,port?:number,protocol?:string,username?:string,password?:string}} patch
 */
export function applyCameraPatch(cam, patch) {
  const info = { ...(cam.DeviceInfo ?? {}) };
  if (patch.address !== undefined) info.Address = patch.address;
  if (patch.port !== undefined) info.Port = patch.port;
  if (patch.protocol !== undefined) { info.ProtocolType = patch.protocol; info.Vendor = patch.protocol; }
  if (patch.username !== undefined) info.UserName = patch.username;
  if (typeof patch.password === 'string' && patch.password !== '') info.Password = patch.password;
  if (patch.enabled !== undefined) info.Enable = patch.enabled;
  return { ...cam, Enable: patch.enabled ?? cam.Enable, DeviceInfo: info };
}

/**
 * Fields of a patch that the recorder did not take (it answers per camera with an unreliable
 * `failedCode`, and silently ignores edits to a channel that stays disabled), so saves are
 * confirmed by reading the camera back.
 * @param {object} patch @param {object|null} view  cameraView() after the save @returns {string[]}
 */
export function unappliedFields(patch, view) {
  if (!view) return Object.keys(patch).filter((k) => k !== 'password');
  const checks = { enabled: 'enabled', address: 'address', port: 'port', protocol: 'protocol', username: 'username' };
  return Object.entries(checks).filter(([k, v]) => patch[k] !== undefined && view[v] !== patch[k]).map(([k]) => k);
}

async function readRaw(session) {
  const res = await secureRpc(session, 'LogicDeviceManager.secGetCameraAll');
  if (!Array.isArray(res.camera)) throw new IsapiError('BAD_RESPONSE', 'The recorder did not return its camera list.');
  return res.camera.filter((c) => c.DeviceID && Number.isInteger(Number(c.UniqueChannel)));
}

async function readStates(session, channels) {
  const reply = await session.rpc('LogicDeviceManager.getCameraState', { uniqueChannels: channels }).catch(() => ({}));
  const states = Array.isArray(reply.params?.states) ? reply.params.states : [];
  return new Map(states.map((s) => [s.channel, String(s.connectionState ?? '').toLowerCase()]));
}

/** Every channel's camera settings, with problems flagged. @returns {Promise<object[]>} */
export async function readCameraConfigs(session) {
  const raw = await readRaw(session);
  const states = await readStates(session, raw.map((c) => Number(c.UniqueChannel)));
  const views = raw.map((c) => cameraView(c, states)).sort((a, b) => a.channel - b.channel);
  return views.map((v) => Object.freeze({ ...v, issues: findIssues(v, views) }));
}

/**
 * Saves one channel's camera settings. Refuses when the recorder hides the stored password and
 * none was typed, so a save can never overwrite a real password with the mask.
 * @param {object} session @param {number} channel 1-based @param {object} patch
 */
export async function updateCameraConfig(session, channel, patch) {
  if (patch.protocol !== undefined && !CAMERA_PROTOCOLS.includes(patch.protocol)) {
    throw new IsapiError('BAD_REQUEST', `Protocol must be one of: ${CAMERA_PROTOCOLS.join(', ')}.`);
  }
  const raw = await readRaw(session);
  const cam = raw.find((c) => Number(c.UniqueChannel) === channel - 1);
  if (!cam) throw new IsapiError('NOT_FOUND', `Channel ${channel} does not exist on this recorder.`);
  const typedPassword = typeof patch.password === 'string' && patch.password !== '';
  if (isMasked(cam.DeviceInfo?.Password) && !typedPassword) {
    throw new IsapiError('BAD_REQUEST', 'The recorder hides this camera\'s password, so it must be typed again to save changes.');
  }
  await secureRpc(session, 'LogicDeviceManager.secSetCamera', { cameras: [applyCameraPatch(cam, patch)] });
  const after = (await readCameraConfigs(session)).find((v) => v.channel === channel) ?? null;
  const missed = unappliedFields(patch, after);
  if (missed.length) {
    const hint = after && !after.enabled ? ' The recorder only saves settings for enabled channels: turn the channel on in the same save.' : '';
    throw new IsapiError('NOT_APPLIED', `The recorder did not apply: ${missed.join(', ')}.${hint}`);
  }
  return after;
}
