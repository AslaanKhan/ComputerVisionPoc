// CP Plus / Dahua "f4" text frames: the older Dahua text protocol that live view uses on the
// SDK port. A frame is the usual 32-byte header (byte 0 = 0xf4, payload length at offset 4)
// followed by "Key:Value\r\n" lines and a blank line. Reverse-engineered from our own device;
// see investigation/video-plan.md §1.2–1.3. Pure functions only — no I/O here.
import { HEADER_SIZE } from './protocol.js';

export const F4_CMD = 0xf4;
/** Empty keepalive frame; the recorder answers with an empty 0xb1 frame. */
export const KEEPALIVE_CMD = 0xa1;

const PASSIVE = 'Dahua.Device.Network.ControlConnection.Passive';
const ACK_SUB_CHANNEL = 'Dahua.Device.Network.ControlConnection.AckSubChannel';
const MONITOR = 'Dahua.Device.Network.Monitor.General';
const REG_SUB_LINK = 'Dahua.Device.Network.RegSubLink.Port';
/** A device-chosen sub-link id: a positive decimal number that fits header bytes 24..27. */
const CONNECT_ID_RE = /^[1-9]\d{0,9}$/;
/** Values go on one line each: no line breaks, and nothing absurdly long. */
const SAFE_VALUE_RE = /^[^\r\n]{0,1024}$/;
const SAFE_KEY_RE = /^[A-Za-z][A-Za-z0-9_.]{0,63}$/;

/**
 * Requests that the recorder's own client sends WITHOUT the closing blank line (seen byte for
 * byte in the KVMS capture of 21 Dec 2026): the playback and download starts.
 */
export const BARE_ENDING = Object.freeze(new Set([
  'Dahua.Device.Network.PlayBack.General', 'Dahua.Device.Network.PlayBack.download',
]));

/**
 * Builds one f4 frame from ordered fields.
 * @param {Record<string, string|number>} fields
 * @returns {Buffer}
 */
export function buildF4(fields) {
  const lines = Object.entries(fields).map(([key, value]) => {
    const text = String(value);
    if (!SAFE_KEY_RE.test(key) || !SAFE_VALUE_RE.test(text)) throw new TypeError(`Invalid f4 field ${key}`);
    return `${key}:${text}\r\n`;
  });
  const ending = BARE_ENDING.has(String(fields.ParameterName ?? '')) ? '' : '\r\n';
  const body = Buffer.from(`${lines.join('')}${ending}`, 'latin1');
  const header = Buffer.alloc(HEADER_SIZE);
  header[0] = F4_CMD;
  header.writeUInt32LE(body.length, 4);
  return Buffer.concat([header, body]);
}

/**
 * Parses an f4 payload into its fields. A repeated key keeps its first value.
 * @param {Buffer} payload
 * @returns {Record<string, string>}
 */
export function parseF4(payload) {
  const fields = {};
  for (const line of payload.toString('latin1').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    const key = line.slice(0, colon);
    if (!(key in fields)) fields[key] = line.slice(colon + 1);
  }
  return Object.freeze(fields);
}

/** The 32-byte keepalive frame (no payload). @returns {Buffer} */
export function keepaliveFrame() {
  const header = Buffer.alloc(HEADER_SIZE);
  header[0] = KEEPALIVE_CMD;
  return header;
}

/** Main session: asks the recorder for a media connection id. */
export const addPassiveConnection = () => ({ Method: 'AddObject', ParameterName: PASSIVE, ConnectProtocol: 0 });

/**
 * Media connection: binds this new socket to a main session and connection id. `encrypt`
 * (Auto Connect sub-links) asks for TLS on it: `Encrypt:1`, byte for byte what Dahua's SDK sent
 * and the real recorder accepted in E-V6 (investigation/video-options.md §10.4).
 * @param {{ sessionId: number, connectionId: string|number, encrypt?: boolean }} ids
 */
export const ackSubChannel = ({ sessionId, connectionId, encrypt = false }) => ({
  TransactionID: 0,
  Method: 'GetParameterNames',
  ParameterName: ACK_SUB_CHANNEL,
  SessionID: sessionId >>> 0,
  ConnectionID: connectionId,
  Encrypt: encrypt ? 1 : 0,
});

/**
 * Main session: starts (state 1) or stops (state 0) one channel's video on a media connection.
 * @param {{ channel: number, stream: number, connectionId: string|number, start: boolean }} opts
 *   channel is 0-based; stream 0 = main, 1 = sub
 */
export const monitor = ({ channel, stream, connectionId, start }) => ({
  Method: 'GetParameterNames',
  ParameterName: MONITOR,
  channel,
  state: start ? 1 : 0,
  ConnectionID: connectionId,
  stream,
  specifictype: 0,
});

/**
 * Auto Connect main session: asks the recorder to dial a new video connection (a "sub-link")
 * back to the server it is registered to. Exactly what Dahua's own SDK sends for live view
 * (investigation/video-options.md §8.1 step 5); `IP`/`Port` 0 mean "the registration server".
 */
export const regSubLink = () => ({
  Method: 'AddObject', ParameterName: REG_SUB_LINK, Use: 3, IP: '0.0.0.0', Port: 0, Token: '',
});

/**
 * The id the recorder chose for the sub-link, from its RegSubLink reply (`ConnectID`); null
 * when the reply is not an OK answer to RegSubLink or carries no usable id.
 * @param {Record<string, string>} reply @returns {string|null}
 */
export function subLinkConnectId(reply) {
  if (!isOk(reply) || reply.ParameterName !== REG_SUB_LINK) return null;
  const id = String(reply.ConnectID ?? '');
  return CONNECT_ID_RE.test(id) && Number(id) <= 0xffffffff ? id : null;
}

/**
 * Auto Connect main session: releases a sub-link once its video is stopped (the SDK sends it
 * after Monitor.General state 0; the recorder then closes the sub-link).
 * @param {string|number} connectionId
 */
export const deleteConnection = (connectionId) => ({
  Method: 'DeleteObject', ParameterName: PASSIVE, ConnectionID: connectionId,
});

/** @param {Record<string, string>} reply @returns {boolean} */
export const isOk = (reply) => reply?.FaultCode === 'OK';

/** Whether a reply is the AckSubChannel answer. @param {Record<string, string>} reply */
export const isAckSubChannelReply = (reply) => reply?.ParameterName === ACK_SUB_CHANNEL
  && reply?.Method === 'GetParameterNamesResponse';
