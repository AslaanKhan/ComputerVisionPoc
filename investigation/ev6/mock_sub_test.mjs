// Offline test of enc_sublink.mjs against a loopback mock recorder (never the real one, never 7000).
// Mock = what the SDK-observed sequence needs from the device: plaintext b4 -> answers the plaintext
// AckSubChannel -> TLS server -> captured bc frames inside TLS.
// Cases: ok (as observed), plain-after-ack (device keeps sending plaintext: must STOP),
// no-reply (device silent: must STOP), encrypt0 check (mock refuses Encrypt != 1).
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEncryptedSubLink, nalTypes } from './enc_sublink.mjs';
import { readFrames } from '../../nvr-viewer/src/cpplus/protocol.js';
import { parseF4, buildF4 } from '../../nvr-viewer/src/cpplus/f4.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAP = path.join(HERE, '..', 'mitm', 'captures', '2026-12-21T06-37-49-345Z');
const REG = fs.readFileSync(path.join(HERE, '..', 'scratch-video', 'ac-conn1.bin'));
const ctx = tls.createSecureContext({ key: fs.readFileSync(path.join(HERE, 'testcert/fake-key.pem')), cert: fs.readFileSync(path.join(HERE, 'testcert/fake-cert.pem')) });
const fd = fs.openSync(path.join(CAP, 'conn7-n2c.bin'), 'r'); const buf = Buffer.alloc(1_500_000); fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
const MEDIA = readFrames(buf).frames.filter((f) => f.header[0] === 0xbc).slice(0, 120).map((f) => Buffer.concat([f.header, f.payload]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 17101;

function mockRecorder(mode, id) {
  const s = net.connect(PORT, '127.0.0.1');
  const b4 = Buffer.from(REG); b4.writeUInt32LE(id, 24); b4[28] = 1; b4[17] = 0;
  let rx = Buffer.alloc(0);
  s.on('connect', () => s.write(b4));
  s.on('error', () => {});
  const onData = (d) => {
    rx = Buffer.concat([rx, d]);
    const { frames } = readFrames(rx);
    if (!frames.length) return;
    s.removeListener('data', onData);
    const q = parseF4(frames[0].payload);
    if (mode === 'no-reply') return;
    if (q.Encrypt !== '1') { s.destroy(); return; }
    s.write(buildF4({ TransactionID: q.TransactionID, Method: 'GetParameterNamesResponse', ParameterName: q.ParameterName, SessionID: q.SessionID, ConnectionID: q.ConnectionID, FaultCode: 'OK' }));
    if (mode === 'plain-after-ack') { MEDIA.slice(0, 5).forEach((m) => s.write(m)); return; }
    s.pause();
    const t = new tls.TLSSocket(s, { isServer: true, secureContext: ctx });
    t.on('error', () => {});
    t.on('secure', async () => { for (const m of MEDIA) { t.write(m); await sleep(2); } });
  };
  s.on('data', onData);
}

async function runCase(mode) {
  const lines = [];
  const say = (x) => lines.push(x);
  const server = net.createServer();
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const accepted = new Promise((r) => server.once('connection', r));
  mockRecorder(mode, 5904037);
  const sock = await accepted;
  let rx = Buffer.alloc(0);
  await new Promise((r) => { const on = (d) => { rx = Buffer.concat([rx, d]); if (rx.length >= 95) { sock.removeListener('data', on); r(); } }; sock.on('data', on); });
  const first = readFrames(rx).frames[0];
  let result;
  try {
    const r = await openEncryptedSubLink({ sock, leftover: rx.subarray(32 + first.payload.length), sessionId: 207871961, connectId: first.header.readUInt32LE(24), say, stepMs: 2000 });
    await sleep(1500);
    result = { ok: true, wire: r.wire, bc: r.media.bcFrames, packets: r.media.packets, nal: r.media.keyframe ? nalTypes(r.media.keyframe.data) : null, parseError: r.media.parseError };
    r.tlsSock.destroy();
  } catch (e) { result = { ok: false, error: e.message }; sock.destroy(); }
  server.close();
  return { mode, result, log: lines };
}

let failed = 0;
for (const [mode, expectOk] of [['ok', true], ['plain-after-ack', false], ['no-reply', false]]) {
  const r = await runCase(mode);
  const w = r.result.wire;
  const pass = r.result.ok === expectOk && (!expectOk || (w.cpavHits === 0 && w.vpsHits === 0 && !w.badRecord && w.records[23] > 0 && r.result.bc > 0 && r.result.nal?.[0] === 32));
  if (!pass) failed++;
  console.log(`${pass ? 'PASS' : 'FAIL'} ${mode}: ${JSON.stringify(r.result)}`);
  if (!pass) console.log(r.log.join('\n'));
}
// Sanity: the same CPAV marker scan does find markers in the plaintext capture (so 0 hits means something).
console.log(`control: CPAV markers in plaintext capture sample = ${MEDIA.reduce((n, m) => n + (m.includes(Buffer.from('CPAV')) ? 1 : 0), 0)} of ${MEDIA.length} frames`);
process.exit(failed ? 1 : 0);
