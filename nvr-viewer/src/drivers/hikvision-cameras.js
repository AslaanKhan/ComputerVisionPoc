// Camera management for Hikvision-platform recorders over ISAPI: which IP camera feeds each
// channel (/ISAPI/ContentMgmt/InputProxy/channels). The same browser-facing shape as
// cpplus-cameras.js, so the Cameras dialog works unchanged. Hikvision never returns camera
// passwords, and a PUT without <password> keeps the stored one, so typing it is optional.
import { IsapiError } from '../isapi/client.js';
import { parseInputProxyStatus, parseXml, positiveNumber, text, toArray } from '../isapi/parsers.js';
import { removeLeaf, setLeaf } from '../isapi/xml-edit.js';
import { optional } from './shared.js';
import { findIssues, unappliedFields } from './cpplus-cameras.js';

/** Protocols offered for editing on Hikvision; the camera's current one is always kept too. */
export const HIKVISION_CAMERA_PROTOCOLS = Object.freeze(['HIKVISION', 'ONVIF']);

export const CAMERA_PATHS = Object.freeze({
  list: '/ISAPI/ContentMgmt/InputProxy/channels',
  status: '/ISAPI/ContentMgmt/InputProxy/channels/status',
  one: (channel) => `/ISAPI/ContentMgmt/InputProxy/channels/${channel}`,
});

const SOURCE = 'sourceInputPortDescriptor';
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;
const RESTART_STATUS = '7';
/** ResponseStatus codes that mean the change was taken (1 OK, 7 reboot required). */
const ACCEPTED_STATUS = new Set(['', '1', '7']);

/**
 * Browser-safe view of one InputProxyChannel (no password: Hikvision never sends it anyway).
 * @param {object} ch  one parsed <InputProxyChannel> @param {Map<number, boolean>} statuses
 */
export function hikCameraView(ch, statuses = new Map()) {
  const src = ch[SOURCE] && typeof ch[SOURCE] === 'object' ? ch[SOURCE] : {};
  const channel = Number(text(ch.id));
  const byName = text(src.addressingFormatType).toLowerCase() === 'hostname';
  return {
    channel,
    deviceId: text(ch.devIndex),
    enabled: true,
    model: '',
    address: byName ? text(src.hostName) : text(src.ipAddress),
    port: positiveNumber(src.managePortNo),
    protocol: text(src.proxyProtocol),
    username: text(src.userName),
    mac: '',
    online: statuses.has(channel) ? statuses.get(channel) : null,
    passwordStored: false,
    // UI hints: a blank password keeps the stored one, channels are not switched off from
    // here (that is a DELETE on Hikvision), and these are the protocols to offer.
    passwordOptional: true,
    canToggle: false,
    protocols: [...HIKVISION_CAMERA_PROTOCOLS],
  };
}

/** @param {string|Buffer} xml @returns {object[]} parsed InputProxyChannel entries with a valid id */
export function parseProxyChannels(xml) {
  const doc = parseXml(xml);
  const list = doc.InputProxyChannelList?.InputProxyChannel ?? doc.InputProxyChannel;
  return toArray(list).filter((ch) => ch && Number.isInteger(Number(text(ch.id))) && Number(text(ch.id)) > 0);
}

/**
 * Throws when a 200 reply carries a ResponseStatus that refuses the change.
 * @param {{ body?: Buffer|string }} res
 * @returns {{ needsRestart: boolean }} needsRestart: taken, but used only once the recorder has restarted
 */
export function checkPutReply(res) {
  let status;
  try { status = parseXml(res?.body ?? '').ResponseStatus; } catch { return { needsRestart: false }; }
  if (!status || typeof status !== 'object') return { needsRestart: false };
  const code = text(status.statusCode);
  if (ACCEPTED_STATUS.has(code)) return { needsRestart: code === RESTART_STATUS || /reboot/i.test(text(status.subStatusCode)) };
  const why = text(status.subStatusCode) || text(status.statusString) || `code ${code}`;
  throw new IsapiError('BAD_RESPONSE', `The recorder rejected the change (${why}).`);
}

/** PUTs an XML document and checks the recorder's answer. */
export async function putXml(client, path, xml) {
  if (typeof client.put !== 'function') throw new IsapiError('NOT_FOUND', 'This connection cannot change recorder settings.');
  return checkPutReply(await client.put(path, xml));
}

/** Every channel's camera settings, with problems flagged. @returns {Promise<object[]>} */
export async function readHikCameraConfigs(client) {
  const res = await client.get(CAMERA_PATHS.list);
  let channels;
  try { channels = parseProxyChannels(res.body); } catch { throw new IsapiError('BAD_RESPONSE'); }
  const statuses = await optional(client, CAMERA_PATHS.status, parseInputProxyStatus, new Map());
  const views = channels.map((c) => hikCameraView(c, statuses)).sort((a, b) => a.channel - b.channel);
  return views.map((v) => Object.freeze({ ...v, issues: findIssues(v, views) }));
}

/**
 * New InputProxyChannel document with the edit applied; the original string is untouched.
 * The password element is only written when one was typed.
 * @param {string|Buffer} xml @param {{address?:string,port?:number,protocol?:string,username?:string,password?:string}} patch
 * @returns {string}
 */
export function applyHikCameraPatch(xml, patch) {
  let doc = Buffer.isBuffer(xml) ? xml.toString('utf8') : String(xml);
  const at = (leaf) => [SOURCE, leaf];
  if (patch.address !== undefined) {
    const isIp = IPV4.test(patch.address);
    doc = setLeaf(doc, at('addressingFormatType'), isIp ? 'ipaddress' : 'hostname', { after: 'proxyProtocol' });
    doc = setLeaf(doc, at(isIp ? 'ipAddress' : 'hostName'), patch.address, { after: 'addressingFormatType' });
    doc = removeLeaf(doc, at(isIp ? 'hostName' : 'ipAddress'));
  }
  if (patch.port !== undefined) doc = setLeaf(doc, at('managePortNo'), patch.port, { after: 'ipAddress' });
  if (patch.protocol !== undefined) doc = setLeaf(doc, at('proxyProtocol'), patch.protocol);
  if (patch.username !== undefined) doc = setLeaf(doc, at('userName'), patch.username, { after: 'srcInputPort' });
  if (typeof patch.password === 'string' && patch.password !== '') {
    doc = setLeaf(doc, at('password'), patch.password, { after: 'userName' });
  } else {
    // Never echo back a password the recorder sent (blank or masked): leaving it out keeps the stored one.
    doc = removeLeaf(doc, at('password'));
  }
  return doc;
}

function checkPatch(patch, current) {
  if (patch.enabled === false) {
    throw new IsapiError('BAD_REQUEST', 'Removing a camera from a channel is not supported for this recorder here yet. Change its address instead, or remove it on the recorder.');
  }
  if (patch.protocol !== undefined && patch.protocol !== current.protocol && !HIKVISION_CAMERA_PROTOCOLS.includes(patch.protocol)) {
    throw new IsapiError('BAD_REQUEST', `Protocol must be one of: ${HIKVISION_CAMERA_PROTOCOLS.join(', ')}.`);
  }
}

/**
 * Saves one channel's camera settings (read the channel, edit it, PUT it back), then reads it
 * back to confirm. A blank password keeps the stored one.
 * @param {object} client @param {number} channel 1-based @param {object} patch
 */
export async function updateHikCameraConfig(client, channel, patch) {
  const path = CAMERA_PATHS.one(channel);
  let res;
  try {
    res = await client.get(path);
  } catch (err) {
    if (err instanceof IsapiError && err.code === 'NOT_FOUND') {
      throw new IsapiError('NOT_FOUND', `Channel ${channel} has no IP camera on this recorder. Add cameras to empty channels on the recorder itself.`);
    }
    throw err;
  }
  const [raw] = parseProxyChannels(res.body);
  if (!raw) throw new IsapiError('BAD_RESPONSE');
  checkPatch(patch, hikCameraView(raw));
  const { enabled, ...edit } = patch;
  await putXml(client, path, applyHikCameraPatch(res.body, edit));
  const after = (await readHikCameraConfigs(client)).find((v) => v.channel === channel) ?? null;
  const missed = unappliedFields(edit, after);
  if (missed.length) throw new IsapiError('NOT_APPLIED', `The recorder did not apply: ${missed.join(', ')}.`);
  return after;
}
