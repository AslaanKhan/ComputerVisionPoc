// A fake CP Plus recorder for tests, on a random loopback port (never a real recorder):
// preamble + TLS + login + f4 live-view control on the main connection, and media
// connections (plaintext, or preamble + TLS) that bind with AckSubChannel and then get
// whatever the test pushes. Also builds CPAV packets and bc frames.
import net from 'node:net';
import tls from 'node:tls';
import { X509Certificate } from 'node:crypto';
import { readFrames } from '../../src/cpplus/protocol.js';
import { buildF4, parseF4 } from '../../src/cpplus/f4.js';

// Throwaway self-signed certificate made for these tests only; it protects nothing.
const KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgRXUXjLDdBR97n1gy
GwrU+zXAPwEazZeYUTMdf38Up8uhRANCAATIr5jkFyluMxW6LLYc3HxNiTa9B724
rzx1NiMfuPl+jDsdy5RJ0MOucVp8ZuF/qus+eR5ayO3X+54YZtb4bJuJ
-----END PRIVATE KEY-----`;
const CERT = `-----BEGIN CERTIFICATE-----
MIIBjDCCATGgAwIBAgIUcZHD+eOISqFHdj9XaukdzyPm7TUwCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPbnZyLXZpZXdlci10ZXN0MCAXDTI2MTIyMTA3MjA0N1oYDzIx
MjYxMTI3MDcyMDQ3WjAaMRgwFgYDVQQDDA9udnItdmlld2VyLXRlc3QwWTATBgcq
hkjOPQIBBggqhkjOPQMBBwNCAATIr5jkFyluMxW6LLYc3HxNiTa9B724rzx1NiMf
uPl+jDsdy5RJ0MOucVp8ZuF/qus+eR5ayO3X+54YZtb4bJuJo1MwUTAdBgNVHQ4E
FgQUht1n4V9yjlBM9nNKMmzclokEaWQwHwYDVR0jBBgwFoAUht1n4V9yjlBM9nNK
MmzclokEaWQwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNJADBGAiEA4m7k
p266R9aPhh7cse9QX6pGmsZzlz4G02lh6eHKV7cCIQCrCx14JC68hYYht8D4FZT5
FXycEhbmCVapKTRPsUSfjQ==
-----END CERTIFICATE-----`;

export const SESSION_ID = 0x1234abcd;

/** One CPAV packet. @returns {Buffer} */
export function cpavPacket({ magic = 'CPAV', type = 0xfd, frameNo = 1, ms = 0, data = Buffer.from('00000001400100000001260100', 'hex'),
  ext = Buffer.from([0x81, 0, 0x0c, 25, 0x80, 0, 80, 46]) } = {}) {
  const total = 24 + ext.length + data.length + 8;
  const header = Buffer.alloc(24);
  header.write(magic, 0, 'latin1');
  header[4] = type;
  header.writeUInt32LE(frameNo, 8);
  header.writeUInt32LE(total, 12);
  header.writeUInt16LE(ms, 20);
  header[22] = ext.length;
  const trailer = Buffer.alloc(8);
  trailer.write(magic.toLowerCase(), 0, 'latin1');
  trailer.writeUInt32LE(total, 4);
  return Buffer.concat([header, ext, data, trailer]);
}

/** Wraps a payload in one bc transport frame. @param {Buffer} payload */
export function bcFrame(payload) {
  const header = Buffer.alloc(32);
  header[0] = 0xbc;
  header.writeUInt32LE(payload.length, 4);
  return Buffer.concat([header, payload]);
}

/** Cuts a byte stream into bc frames of at most `piece` bytes (the recorder uses 32 KB). */
export const bcPieces = (bytes, piece = 32768) => {
  const out = [];
  for (let i = 0; i < bytes.length; i += piece) out.push(bcFrame(bytes.subarray(i, i + piece)));
  return Buffer.concat(out);
};

const header32 = (cmd) => { const h = Buffer.alloc(32); h[0] = cmd; return h; };

/** The recorder's side of TLS on a raw socket (throwaway test certificate). @param {import('node:net').Socket} socket */
export const serverTls = (socket, { key = KEY, cert = CERT } = {}) => new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext({ key, cert }) });

/** A second throwaway certificate (a different "recorder"), for certificate-mismatch tests only. */
export const OTHER_IDENTITY = Object.freeze({
  key: `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgV7Ht/TTlhe5mqG2k
2Ui1kNGksaYFcokCQv1GyJrStK2hRANCAARv2St7d80VSXkYD7yvchvMrKzn9ND/
JIDTP73F6JIT009e2C+5/Ok8Wn/RmA6wPezpP9TgI8p5lneUCGz+sNh7
-----END PRIVATE KEY-----`,
  cert: `-----BEGIN CERTIFICATE-----
MIIBlzCCAT2gAwIBAgIUWXS+PJCs7pxnjrIisecYYr7j2CMwCgYIKoZIzj0EAwIw
IDEeMBwGA1UEAwwVbnZyLXZpZXdlci10ZXN0LW90aGVyMCAXDTI2MTIyMTA5Mzkz
NloYDzIxMjYxMTI3MDkzOTM2WjAgMR4wHAYDVQQDDBVudnItdmlld2VyLXRlc3Qt
b3RoZXIwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARv2St7d80VSXkYD7yvchvM
rKzn9ND/JIDTP73F6JIT009e2C+5/Ok8Wn/RmA6wPezpP9TgI8p5lneUCGz+sNh7
o1MwUTAdBgNVHQ4EFgQUhj58+koRb7ztTopj/ithyV+TJAQwHwYDVR0jBBgwFoAU
hj58+koRb7ztTopj/ithyV+TJAQwDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQD
AgNIADBFAiEAkAnUKsPd1VGhVfWRUr9CMPt/T/3uffGR1LrEaXqqmJQCIEyy53ue
BMvESQ2RiVAetUuh/5LzUguoTgc8QYyaFT51
-----END CERTIFICATE-----`,
});

/** SHA-256 of a PEM certificate as 64 lowercase hex digits (the form of a record's tlsPin). */
export const pinOf = (pem) => new X509Certificate(pem).fingerprint256.replace(/:/g, '').toLowerCase();
/** The pin of the mock recorder's usual certificate. */
export const MOCK_PIN = pinOf(CERT);

/** Upgrades a raw socket to TLS (server side) after answering the preamble. */
function upgrade(socket, rest) {
  socket.write(header32(0xb0));
  const secure = serverTls(socket);
  if (rest.length) socket.unshift(rest);
  return secure;
}

/**
 * @param {{ refuseAck?: boolean, refuseStart?: boolean, binaryReply?: ((frame: { header: Buffer, payload: Buffer }) => Buffer|null)|null }} [opts]
 *   binaryReply: answers other binary frames on the main session (e.g. the 0xa5 month query): returns
 *   the answer, or null and writes later with its second argument
 */
export async function startMockRecorder({ refuseLogin = false, refuseAck = false, refuseStart = false, replyDelayMs = 0, rpcReply = null, binaryReply = null } = {}) {
  const calls = [];
  /** Every f4 body the main session received, as text (field order and endings). */
  const rawF4 = [];
  /** Every other binary frame the main session received, whole. */
  const binaryFrames = [];
  const subs = new Map(); // connectionId -> media socket
  const mains = new Set();
  let nextConnection = 500;
  let keepalives = 0;
  let loginCount = 0;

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

  const mainHandler = (secure) => {
    mains.add(secure);
    secure.on('close', () => mains.delete(secure));
    let logins = 0;
    onFrames(secure, ({ header, payload }) => {
      const cmd = header[0];
      if (cmd === 0xae) {
        logins += 1;
        if (logins === 1) {
          const body = Buffer.from('Realm:Login to mock\r\nRandom:42\r\n', 'latin1');
          const h = header32(0xb0); h.writeUInt32LE(body.length, 4);
          secure.write(Buffer.concat([h, body]));
        } else {
          loginCount += 1;
          const h = header32(0xb0); h[8] = refuseLogin ? 0x01 : 0x00; h[9] = refuseLogin ? 0x00 : 0x08; h.writeUInt32LE(SESSION_ID, 16); h[29] = 5;
          secure.write(h);
        }
        return;
      }
      if (cmd === 0xf6) {
        const msg = JSON.parse(payload.toString('latin1'));
        calls.push({ rpc: msg.method, params: msg.params, object: msg.object });
        const answer = rpcReply?.(msg) ?? { result: true };
        const body = Buffer.from(JSON.stringify({ id: msg.id, ...answer, session: SESSION_ID }), 'latin1');
        const h = header32(0xf6); h.writeUInt32LE(body.length, 4);
        secure.write(Buffer.concat([h, body]));
        return;
      }
      if (cmd !== 0xf4) {
        binaryFrames.push(Buffer.concat([header, payload]));
        const answer = binaryReply?.({ header, payload }, (bytes) => secure.write(bytes));
        if (answer) secure.write(answer);
        return;
      }
      const req = parseF4(payload);
      calls.push(req);
      rawF4.push(payload.toString('latin1'));
      const base = { TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: req.ParameterName };
      if (req.Method === 'AddObject') {
        nextConnection += 1;
        secure.write(buildF4({ ...base, FaultCode: 'OK', IP: '0.0.0.0', Port: 0, ConnectionID: nextConnection }));
      } else {
        const refuse = refuseStart && req.state === '1';
        // An unrelated notification first: replies are matched by TransactionID, not order.
        secure.write(buildF4({ TransactionID: 9999, Method: 'Inform', ParameterName: 'Mock.Notice' }));
        const reply = () => { calls.push({ replied: req.TransactionID, state: req.state }); secure.write(buildF4({ ...base, FaultCode: refuse ? 'Error' : 'OK' })); };
        if (replyDelayMs) setTimeout(reply, replyDelayMs); else reply();
      }
    });
  };

  const subHandler = (stream) => {
    onFrames(stream, ({ header, payload }) => {
      if (header[0] === 0xa1) { keepalives += 1; stream.write(header32(0xb1)); return; }
      if (header[0] !== 0xf4) return;
      const req = parseF4(payload);
      calls.push({ sub: true, ...req });
      if (Number(req.SessionID) !== SESSION_ID) { stream.destroy(); return; }
      subs.set(String(req.ConnectionID), stream);
      stream.write(buildF4({ ...req, Method: `${req.Method}Response`, FaultCode: refuseAck ? 'Error' : 'OK' }));
    });
  };

  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.once('data', (first) => {
      if (first[0] === 0xae) {
        // A preamble: either the main session (logs in) or a secure media connection (binds).
        const secure = upgrade(socket, first.subarray(32));
        secure.once('data', (chunk) => {
          secure.unshift(chunk);
          if (chunk[0] === 0xae) mainHandler(secure); else subHandler(secure);
        });
        return;
      }
      socket.unshift(first);
      subHandler(socket);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: server.address().port,
    calls,
    rawF4,
    binaryFrames,
    keepalives: () => keepalives,
    logins: () => loginCount,
    /** Sends bytes on a bound media connection. */
    push(connectionId, bytes) { subs.get(String(connectionId))?.write(bytes); },
    sub: (connectionId) => subs.get(String(connectionId)),
    /** Ends every main session (as a recorder reboot would). */
    dropMains() { for (const m of mains) m.destroy(); },
    close: () => new Promise((resolve) => {
      for (const s of subs.values()) s.destroy();
      for (const m of mains) m.destroy();
      server.close(() => resolve());
    }),
  };
}
