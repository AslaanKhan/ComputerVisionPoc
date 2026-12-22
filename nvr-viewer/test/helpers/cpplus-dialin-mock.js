// A fake CP Plus recorder that DIALS IN, for Auto Connect tests (never a real recorder): it
// connects to the app's listener on a random loopback port, registers with the byte-exact
// frames the real recorder sent in E-V5 (investigation/ev5/ev5-2026-12-21T08-52-01-081Z.log),
// logs in over TLS, and answers RegSubLink by dialling a video sub-link back to the same
// listener, announcing the ConnectID in its first frame. The sub-link stays plaintext after an
// AckSubChannel Encrypt:0; after Encrypt:1 it answers one plaintext OK and becomes the TLS
// server, as the real recorder did in E-V6 (investigation/video-options.md §10.4).
import net from 'node:net';
import { once } from 'node:events';
import { readFrames } from '../../src/cpplus/protocol.js';
import { buildF4, parseF4 } from '../../src/cpplus/f4.js';
import { SESSION_ID, serverTls } from './cpplus-mock.js';

const NVR001_PAYLOAD = `4e5652303031${'00'.repeat(57)}`; // "NVR001", zero-padded to 63 bytes

/** Frames exactly as the real recorder sent them (E-V5, 2026-12-21). */
export const OBSERVED = Object.freeze({
  /** Main registration: bytes 24..27 = 0, byte 17 = 1. */
  mainRegistration: Buffer.from(`b40000003f000000070000000000000000010000000000000000000000000000${NVR001_PAYLOAD}`, 'hex'),
  /** Video sub-link: bytes 24..27 = ConnectID 5904037 (LE), byte 28 = 1. Payload bytes after
   *  the first 32 were not logged; zero padding as in the main frame is assumed. */
  subLinkRegistration: Buffer.from(`b40000003f00000007000000000000000000000000000000a5165a0001000000${NVR001_PAYLOAD}`, 'hex'),
  /** The reply to our preamble on the main dial. */
  preambleReply: Buffer.from(`be00007800000000010f${'00'.repeat(22)}`, 'hex'),
  connectId: '5904037',
  /** The real AddObjectResponse fields, in the recorder's order (TransactionID set per request). */
  regSubLinkReply: Object.freeze({
    Method: 'AddObjectResponse', ParameterName: 'Dahua.Device.Network.RegSubLink.Port', FaultCode: 'OK',
    IP: '0.0.0.0', Port: '0', ConnectID: '5904037', Use: '3',
  }),
});

/**
 * A registration frame like the recorder's: `b4`, type 7, the id as payload (63 bytes).
 * @param {{ id?: string, connectId?: number, channel?: number }} [opts]
 */
export function registrationFrame({ id = 'NVR001', connectId = 0, channel = 0 } = {}) {
  const header = Buffer.alloc(32);
  header[0] = 0xb4;
  header.writeUInt32LE(63, 4);
  header[8] = 7;
  if (!connectId) header[17] = 1;
  header.writeUInt32LE(connectId, 24);
  header[28] = channel;
  const payload = Buffer.alloc(63);
  payload.write(id, 0, 'latin1');
  return Buffer.concat([header, payload]);
}

const header32 = (cmd) => { const h = Buffer.alloc(32); h[0] = cmd; return h; };

const onFrames = (stream, handle) => {
  let rx = Buffer.alloc(0);
  stream.on('data', (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    const { frames, rest } = readFrames(rx);
    rx = Buffer.from(rest);
    frames.forEach((f) => handle(f));
  });
  stream.on('error', () => {});
};

/**
 * @param {{ port: number, registrationId?: string, speakFirst?: boolean, dialBack?: boolean,
 *   dialBackDelayMs?: number, refuseRegSubLink?: boolean, firstConnectId?: number,
 *   subLink?: { ack?: 'ok'|'error'|'extra'|'silent'|'tls-first', identity?: { key: string, cert: string },
 *     stallTls?: boolean } }} opts
 *   speakFirst: send the registration before our preamble (what the recorder does if we wait);
 *   dialBack: false = answer RegSubLink but never dial the sub-link;
 *   subLink: how an encrypted sub-link (AckSubChannel Encrypt:1) is answered: `ack` 'ok' (as
 *   observed: one plaintext OK, then TLS server), 'error', 'extra' (OK plus more plaintext),
 *   'silent', 'tls-first' (TLS bytes instead of the OK); `identity` another TLS certificate;
 *   `stallTls` never completes the TLS handshake
 */
export function createDialInRecorder({
  port, registrationId = 'NVR001', speakFirst = true, dialBack = true, dialBackDelayMs = 30,
  refuseRegSubLink = false, firstConnectId = Number(OBSERVED.connectId), subLink = {},
}) {
  const calls = [];
  const subs = new Map(); // connectId -> { socket, gotPreamble, closed }
  const sockets = new Set();
  let nextConnectId = firstConnectId;
  let loginFrames = 0; // realm requests and logins received, over every main dial
  const track = (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); return s; };

  const connect = async () => {
    const socket = track(net.connect({ host: '127.0.0.1', port }));
    socket.on('error', () => {});
    await once(socket, 'connect');
    return socket;
  };

  /** Answers one f4 request on a sub-link (plaintext or inside TLS) as the recorder does. */
  const answerSub = (stream, req) => stream.write(buildF4({ ...req, Method: `${req.Method}Response`, FaultCode: 'OK' }));

  /** Serves a sub-link's frames: keepalives and f4 requests (Encrypt:1 switches to TLS, see subLink). */
  function serveSub(sub, stream, plaintext) {
    let rx = Buffer.alloc(0);
    const onData = (chunk) => {
      rx = Buffer.concat([rx, chunk]);
      const { frames, rest } = readFrames(rx);
      rx = Buffer.from(rest);
      for (const { header, payload } of frames) {
        if (header[0] === 0xae) { sub.gotPreamble = true; continue; }
        if (header[0] === 0xa1) { calls.push({ sub: true, keepalive: true, tls: !plaintext }); stream.write(header32(0xb1)); continue; }
        if (header[0] !== 0xf4) continue;
        const req = parseF4(payload);
        calls.push({ sub: true, tls: !plaintext, ...req });
        if (plaintext && req.Encrypt === '1') { stream.removeListener('data', onData); startSubTls(sub, req); return; }
        answerSub(stream, req);
      }
    };
    stream.on('data', onData);
    stream.on('error', () => {});
  }

  /** The observed E-V6 sequence: a plaintext OK to Encrypt:1, then we are the TLS server. */
  function startSubTls(sub, req) {
    const { socket } = sub;
    const { ack = 'ok', identity, stallTls = false } = subLink;
    sub.encrypted = true;
    if (ack === 'silent') return;
    if (ack === 'tls-first') { socket.write(Buffer.from('160303002a0200', 'hex')); return; }
    const reply = buildF4({
      TransactionID: req.TransactionID, Method: 'GetParameterNamesResponse', ParameterName: req.ParameterName,
      SessionID: req.SessionID, ConnectionID: req.ConnectionID, FaultCode: ack === 'error' ? 'Error' : 'OK',
    });
    socket.write(ack === 'extra' ? Buffer.concat([reply, header32(0xb1)]) : reply);
    if (ack === 'error' || stallTls) return;
    socket.pause();
    const secure = serverTls(socket, identity);
    secure.on('error', () => {});
    secure.once('secure', () => { sub.secured = true; calls.push({ sub: true, tlsUp: true }); });
    sub.stream = secure;
    serveSub(sub, secure, false);
  }

  function openSubLink(connectId) {
    const socket = track(net.connect({ host: '127.0.0.1', port }));
    const sub = { socket, stream: socket, gotPreamble: false, closed: false, encrypted: false, secured: false };
    subs.set(String(connectId), sub);
    socket.on('connect', () => socket.write(connectId === Number(OBSERVED.connectId) && registrationId === 'NVR001'
      ? OBSERVED.subLinkRegistration : registrationFrame({ id: registrationId, connectId, channel: 1 })));
    socket.on('close', () => { sub.closed = true; });
    serveSub(sub, socket, true);
  }

  function onF4(secure, req) {
    calls.push(req);
    const base = { TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: req.ParameterName };
    if (req.Method === 'AddObject' && req.ParameterName === OBSERVED.regSubLinkReply.ParameterName) {
      if (refuseRegSubLink) { secure.write(buildF4({ ...base, FaultCode: 'Error' })); return; }
      const connectId = nextConnectId;
      nextConnectId += 1;
      secure.write(buildF4({ TransactionID: req.TransactionID, ...OBSERVED.regSubLinkReply, ConnectID: connectId }));
      if (dialBack) setTimeout(() => openSubLink(connectId), dialBackDelayMs);
      return;
    }
    if (req.Method === 'DeleteObject') {
      secure.write(buildF4({ ...base, FaultCode: 'OK', ConnectionID: req.ConnectionID }));
      setTimeout(() => subs.get(String(req.ConnectionID))?.socket.destroy(), 5); // as the recorder did
      return;
    }
    secure.write(buildF4({ ...base, FaultCode: 'OK' }));
  }

  function onMain(secure) {
    let logins = 0;
    onFrames(secure, ({ header, payload }) => {
      if (header[0] === 0xae) {
        logins += 1;
        loginFrames += 1;
        if (logins === 1) {
          const body = Buffer.from('Realm:Login to mock\r\nRandom:42\r\n', 'latin1');
          const h = header32(0xb0); h.writeUInt32LE(body.length, 4);
          secure.write(Buffer.concat([h, body]));
        } else {
          const h = header32(0xb0); h[8] = 0x00; h[9] = 0x08; h.writeUInt32LE(SESSION_ID, 16); h[29] = 5;
          secure.write(h);
        }
        return;
      }
      if (header[0] === 0xf6) {
        const msg = JSON.parse(payload.toString('latin1'));
        calls.push({ rpc: msg.method });
        const body = Buffer.from(JSON.stringify({ id: msg.id, result: true, session: SESSION_ID }), 'latin1');
        const h = header32(0xf6); h.writeUInt32LE(body.length, 4);
        secure.write(Buffer.concat([h, body]));
        return;
      }
      if (header[0] === 0xf4) onF4(secure, parseF4(payload));
    });
  }

  return {
    calls,
    subs,
    /** How many sign-in frames (realm request + login) the app sent on main dials. */
    loginFrames: () => loginFrames,
    /**
     * Dials the listener and registers; resolves once the preamble arrived (and TLS is set up
     * on our side). `dropAfterPreamble`: reset right after it, as a stale first dial does.
     * @returns {Promise<{ socket: import('node:net').Socket, sawPreambleFirst: boolean }>}
     */
    async register({ dropAfterPreamble = false } = {}) {
      const socket = await connect();
      let spoke = false;
      const regFrame = registrationId === 'NVR001' ? OBSERVED.mainRegistration : registrationFrame({ id: registrationId });
      // Speaking first only while the preamble has not come: once it is answered the link turns to TLS, and a
      // late plaintext registration would break the handshake (on a busy machine the preamble can win the race).
      const speak = speakFirst ? setTimeout(() => { if (!socket.destroyed) { spoke = true; socket.write(regFrame); } }, 20) : null;
      return new Promise((resolve) => {
        let pre = Buffer.alloc(0);
        const onPre = (chunk) => {
          pre = Buffer.concat([pre, chunk]);
          if (pre.length < 32) return;
          clearTimeout(speak);
          socket.removeListener('data', onPre);
          const sawPreambleFirst = !spoke;
          if (dropAfterPreamble || pre[0] !== 0xae) { socket.destroy(); resolve({ socket, sawPreambleFirst }); return; }
          socket.write(OBSERVED.preambleReply);
          if (!spoke) socket.write(regFrame);
          const secure = serverTls(socket);
          if (pre.length > 32) socket.unshift(pre.subarray(32));
          onMain(secure);
          resolve({ socket: secure, sawPreambleFirst });
        };
        socket.on('data', onPre);
      });
    },
    /** Opens a raw connection to the listener and sends `bytes` (an unexpected dial). */
    async dialRaw(bytes) {
      const socket = await connect();
      socket.write(bytes);
      return socket;
    },
    /** Sends bytes on a sub-link (inside its TLS once encrypted). */
    push(connectId, bytes) { subs.get(String(connectId))?.stream.write(bytes); },
    close() { for (const s of sockets) s.destroy(); },
  };
}
