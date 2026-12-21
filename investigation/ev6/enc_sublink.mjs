// E-V6: the encrypted sub-link handshake, exactly as the stock Dahua NetSDK 3.6.1 does it when it
// is an auto-register platform with emTLSCap = TLS_COMPEL (2) or TLS_ADAPTER (1)
// (observed against the loopback fake, ev6/fake_*.out runs t2c, t2d, t2e, t1):
//   1. recorder -> us   plaintext b4 (ConnectID at header bytes 24..27)        [read by the caller]
//   2. us -> recorder   plaintext f4 AckSubChannel ... Encrypt:1
//   3. recorder -> us   plaintext f4 GetParameterNamesResponse ... FaultCode:OK  (SDK waits for it)
//   4. us -> recorder   TLS 1.2 ClientHello: WE are the TLS client; no preamble on the sub-link
//   5. everything after (bc media, a1/b1 keepalives) is inside that TLS session.
// Any deviation throws (the caller stops and cleans up). Nothing is written to disk.
import tls from 'node:tls';
import { Duplex } from 'node:stream';
import { buildF4, ackSubChannel, isOk, isAckSubChannelReply, parseF4 } from '../../nvr-viewer/src/cpplus/f4.js';
import { createSubChannelParser, MEDIA_CMD } from '../../nvr-viewer/src/cpplus/cpav.js';
import { readFrames } from '../../nvr-viewer/src/cpplus/protocol.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CPAV = Buffer.from('CPAV', 'latin1');
const HEVC_VPS = Buffer.from([0x00, 0x00, 0x01, 0x40, 0x01]);

/** Streaming checks over the raw wire bytes (ciphertext): TLS record walk + plaintext markers. */
export function createWireScan() {
  const s = { bytes: 0, records: { 20: 0, 21: 0, 22: 0, 23: 0 }, badRecord: null, cpavHits: 0, vpsHits: 0, firstHex: '' };
  let need = 0;           // bytes of the current record body still to skip
  let head = Buffer.alloc(0);
  let tail = Buffer.alloc(0);
  const count = (buf, pat) => { let n = 0; for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) n++; return n; };
  return {
    stats: s,
    push(d) {
      if (!s.firstHex) s.firstHex = d.subarray(0, 24).toString('hex');
      s.bytes += d.length;
      const win = Buffer.concat([tail, d]);
      s.cpavHits += count(win, CPAV);
      s.vpsHits += count(win, HEVC_VPS);
      tail = Buffer.from(win.subarray(Math.max(0, win.length - 4)));
      let off = 0;
      while (off < d.length) {
        if (need > 0) { const k = Math.min(need, d.length - off); need -= k; off += k; continue; }
        const k = Math.min(5 - head.length, d.length - off);
        head = Buffer.concat([head, d.subarray(off, off + k)]); off += k;
        if (head.length < 5) break;
        const type = head[0];
        if (!(type in s.records) || head[1] !== 0x03) { s.badRecord ??= head.toString('hex'); }
        else s.records[type]++;
        need = head.readUInt16BE(3);
        head = Buffer.alloc(0);
      }
    },
  };
}

/**
 * Runs steps 2-5 on a dial-back socket whose b4 the caller already consumed.
 * @returns {Promise<{ tlsSock: tls.TLSSocket, wire: object, media: object, ackReply: object }>}
 */
export async function openEncryptedSubLink({ sock, leftover = Buffer.alloc(0), sessionId, connectId, say, stepMs = 5000, onPacket = () => {} }) {
  if (leftover.length) throw new Error(`STOP: ${leftover.length} unexpected bytes after the sub-link b4: ${leftover.subarray(0, 32).toString('hex')}`);
  let phase = 'plain';
  let plainRx = Buffer.alloc(0);
  const wire = createWireScan();
  const tap = new Duplex({
    read() {},
    write(chunk, _enc, cb) { sock.write(chunk, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  sock.on('data', (d) => {
    if (phase === 'plain') { plainRx = Buffer.concat([plainRx, d]); return; }
    wire.push(d);
    tap.push(d);
  });
  sock.on('end', () => tap.push(null));
  sock.on('close', () => say(`sub-link socket closed (wire in ${sock.bytesRead} B, out ${sock.bytesWritten} B)`));
  sock.on('error', (e) => say(`sub-link socket error ${e.message}`));

  // ---- step 2 ----
  const ack = { ...ackSubChannel({ sessionId, connectionId: connectId }), Encrypt: 1 };
  const ackFrame = buildF4(ack);
  say(`SEND plaintext AckSubChannel ${JSON.stringify(ack)} header=${ackFrame.subarray(0, 32).toString('hex')}`);
  sock.write(ackFrame);

  // ---- step 3 ----
  let ackReply = null;
  for (let i = 0; i < stepMs / 50; i++) {
    const { frames, rest } = readFrames(plainRx);
    if (frames.length) {
      const f = frames[0];
      if (f.header[0] !== 0xf4) throw new Error(`STOP: first sub-link reply is cmd 0x${f.header[0].toString(16)}, not f4 (${plainRx.subarray(0, 48).toString('hex')})`);
      ackReply = parseF4(f.payload);
      say(`AckSubChannel reply (plaintext): ${JSON.stringify(ackReply)} header=${f.header.toString('hex')}`);
      const extra = frames.length > 1 || rest.length;
      if (!isAckSubChannelReply(ackReply) || !isOk(ackReply)) throw new Error('STOP: AckSubChannel reply not OK');
      if (extra) throw new Error(`STOP: more plaintext after the ack (${plainRx.length} B total): ${plainRx.subarray(0, 64).toString('hex')}`);
      break;
    }
    if (plainRx.length >= 2 && plainRx[0] === 0x16 && plainRx[1] === 0x03) throw new Error('STOP: recorder started TLS itself (ServerHello/ClientHello) instead of answering the ack');
    if (sock.destroyed) throw new Error(`STOP: sub-link closed before the ack reply (${plainRx.length} B: ${plainRx.subarray(0, 48).toString('hex')})`);
    await sleep(50);
  }
  if (!ackReply) throw new Error(`STOP: no AckSubChannel reply within ${stepMs} ms (${plainRx.length} B: ${plainRx.subarray(0, 48).toString('hex')})`);

  // ---- step 4: we start TLS as the client (no preamble) ----
  phase = 'tls';
  say('START TLS 1.2 as client on the sub-link (no preamble), as the SDK did');
  const tlsSock = tls.connect({ socket: tap, rejectUnauthorized: false, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2' });
  const media = { bcFrames: 0, bcBytes: 0, packets: 0, keyframe: null, firstMediaAt: 0, otherFrames: [], f4: [], parseError: null };
  try {
    await Promise.race([
      new Promise((r, j) => { tlsSock.once('secureConnect', r); tlsSock.once('error', j); tlsSock.once('close', () => j(new Error('closed during handshake'))); }),
      sleep(stepMs).then(() => { throw new Error('timeout'); }),
    ]);
  } catch (e) {
    tlsSock.destroy();
    throw new Error(`STOP: sub-link TLS handshake failed: ${e.message} (wire in after ack: ${wire.stats.bytes} B, first ${wire.stats.firstHex})`);
  }
  const cert = tlsSock.getPeerCertificate();
  say(`sub-link TLS up: ${tlsSock.getProtocol()} ${tlsSock.getCipher()?.name}; peer CN=${cert?.subject?.CN} issuer=${cert?.issuer?.O}/${cert?.issuer?.OU}/${cert?.issuer?.CN} SHA-256=${cert?.fingerprint256}`);

  // ---- step 5: media inside TLS ----
  const parser = createSubChannelParser({
    onF4: (f) => { media.f4.push(f); say(`sub f4 (inside TLS): ${JSON.stringify(f)}`); },
    onPacket: (p) => { media.packets++; if (p.keyframe && !media.keyframe) media.keyframe = p; onPacket(p); },
  });
  let rx = Buffer.alloc(0);
  tlsSock.on('data', (d) => {
    try { parser.push(d); } catch (e) { media.parseError ??= e.message; }
    rx = Buffer.concat([rx, d]);
    const { frames, rest } = readFrames(rx);
    rx = Buffer.from(rest);
    for (const f of frames) {
      if (f.header[0] === MEDIA_CMD) { media.bcFrames++; media.bcBytes += f.payload.length; media.firstMediaAt ||= Date.now(); }
      else if (f.header[0] !== 0xf4 && media.otherFrames.length < 10) media.otherFrames.push(f.header[0].toString(16));
    }
  });
  tlsSock.on('error', (e) => say(`sub-link TLS error ${e.message}`));
  return { tlsSock, wire: wire.stats, media, ackReply };
}

/** HEVC NAL unit types found in a keyframe's Annex-B data (structural check, no decode). */
export function nalTypes(data, max = 12) {
  const nals = [];
  for (let i = 0; i + 4 < data.length && nals.length < max; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) { nals.push((data[i + 3] >> 1) & 0x3f); i += 3; }
  }
  return nals;
}
