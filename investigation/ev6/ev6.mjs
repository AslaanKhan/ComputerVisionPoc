// E-V6 (approved, ONE attempt): encrypted Auto Connect sub-link on the real CP Plus recorder.
// Main session exactly as E-V5 (ev5/ev5.mjs): listener on :7000, preamble + TLS + login,
// AddObject RegSubLink.Port, wait for the dial-back's plaintext b4 carrying the ConnectID.
// NEW, and only this: the sub-link handshake the stock Dahua NetSDK uses with emTLSCap=2
// (observed in ev6 runs t2c/t2d/t2e against the loopback fake): plaintext AckSubChannel with
// Encrypt:1, wait for its plaintext OK, then TLS 1.2 with us as the client, media inside TLS.
// Meeting Room 1 (channel index 1) sub stream (1) for ~30 s. Stop at the first deviation; no
// retries, no variants. Credentials from env only. No video is written to disk.
import net from 'node:net';
import tls from 'node:tls';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CpplusSession } from '../../nvr-viewer/src/cpplus/session.js';
import { monitor, isOk, regSubLink, deleteConnection } from '../../nvr-viewer/src/cpplus/f4.js';
import { readFrames } from '../../nvr-viewer/src/cpplus/protocol.js';
import { openEncryptedSubLink, nalTypes } from './enc_sublink.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NVR_IP = '192.168.1.5';
const PORT = 7000;
const CHANNEL = 1;
const STREAM = 1;
const STEP_MS = 5000;
const MEDIA_MS = 30_000;
const LOG = path.join(HERE, `ev6-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
const logStream = fs.createWriteStream(LOG);
const say = (s) => { const l = `[${new Date().toISOString()}] ${s}`; console.log(l); logStream.write(`${l}\n`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`timeout: ${what}`); })]);
const plain = (a) => String(a).replace(/^::ffff:/, '');

// Observation only: record the recorder's certificate fingerprint on every TLS link we open
// (the main session in session.js and the sub-link both call tls.connect). Behaviour unchanged.
const certSeen = [];
const origConnect = tls.connect;
tls.connect = (...args) => {
  const t = origConnect(...args);
  t.once('secureConnect', () => {
    const c = t.getPeerCertificate();
    certSeen.push(c?.fingerprint256);
    say(`TLS link #${certSeen.length} cert: subject CN=${c?.subject?.CN} issuer=${c?.issuer?.O}/${c?.issuer?.OU}/${c?.issuer?.CN} valid ${c?.valid_from} -> ${c?.valid_to} SHA-256=${c?.fingerprint256}`);
  });
  return t;
};

let main = null;
let mainClosed = false;
const inbound = [];
let waitingDial = null;
let outcome = 'not started';

const server = net.createServer((sock) => {
  const from = plain(sock.remoteAddress);
  if (from !== NVR_IP) { say(`reject connection from ${from}`); sock.destroy(); return; }
  if (!main) {
    say(`MAIN registration connection from ${from}:${sock.remotePort}`);
    const s = new CpplusSession({ timeoutMs: 10_000 });
    const ready = s.open(sock, { awaitRegistration: true });
    ready.catch(() => {});
    main = { s, sock, ready };
    return;
  }
  const entry = { sock, rx: Buffer.alloc(0), at: Date.now(), port: sock.remotePort };
  say(`INBOUND #${inbound.length + 1} from ${from}:${sock.remotePort}; staying silent`);
  const collect = (d) => { entry.rx = Buffer.concat([entry.rx, d]); };
  entry.collect = collect;
  sock.on('data', collect);
  inbound.push(entry);
  waitingDial?.(entry);
});

async function cleanup(sub, connectId, monitorStarted) {
  if (mainClosed) { say('main session already closed: cannot send cleanup'); try { sub?.destroy(); } catch { /* ignore */ } return; }
  try {
    if (monitorStarted) say(`Monitor.General state:0 -> ${JSON.stringify(await withTimeout(main.s.f4(monitor({ channel: CHANNEL, stream: STREAM, connectionId: connectId, start: false })), STEP_MS, 'monitor stop'))}`);
    if (connectId) say(`DeleteObject -> ${JSON.stringify(await withTimeout(main.s.f4(deleteConnection(connectId)), STEP_MS, 'DeleteObject'))}`);
  } catch (e) { say(`cleanup step: ${e.message}`); }
  await sleep(300);
  try { sub?.destroy(); } catch { /* ignore */ }
  try { await withTimeout(main.s.rpc('global.logout', null), STEP_MS, 'logout'); say('logout OK'); } catch (e) { say(`logout: ${e.message}`); }
  main.s.close();
}

const stop = (why) => { outcome = `STOP: ${why}`; say(outcome); };

async function run() {
  if (!process.env.CPPLUS_USER || !process.env.CPPLUS_PASS) { outcome = 'no credentials in env'; return; }
  await new Promise((r) => server.listen(PORT, '0.0.0.0', r));
  say(`listening on :${PORT}; waiting for the recorder's Auto Connect dial (up to 60 s)`);
  for (let attempt = 1; ; attempt++) {
    for (let i = 0; i < 60 && !main; i++) await sleep(1000);
    if (!main) { outcome = 'no registration dial'; return; }
    try { await withTimeout(main.ready, 15_000, 'preamble/TLS'); break; } catch (e) {
      say(`registration attempt ${attempt} failed before login (${e.message}); nothing was sent but the preamble`);
      try { main.s.close(); } catch { /* ignore */ }
      main = null;
      if (attempt >= 3) { outcome = 'registration failed 3 times'; return; }
    }
  }
  main.s.on('close', () => { mainClosed = true; say('MAIN SESSION CLOSED'); });
  say(`registration id=${main.s.registrationId}; main TLS up`);
  await main.s.login(process.env.CPPLUS_USER, process.env.CPPLUS_PASS);
  say(`login OK session=${main.s.sessionId} triesLeft=${main.s.triesLeft}`);
  if (main.s.triesLeft !== null && main.s.triesLeft < 3) { stop('tries < 3'); return cleanup(null, null, false); }
  main.s.on('f4', (f) => say(`main unsolicited f4: ${JSON.stringify(f)}`));

  // ---- RegSubLink (unchanged from E-V5) ----
  const dialPromise = new Promise((r) => { waitingDial = r; });
  let reply;
  try { reply = await withTimeout(main.s.f4(regSubLink()), STEP_MS, 'RegSubLink reply'); } catch (e) { stop(e.message); return cleanup(null, null, false); }
  say(`RegSubLink REPLY ${JSON.stringify(reply)}`);
  const connectId = reply.ConnectID;
  if (!isOk(reply) || !connectId) { stop('RegSubLink reply not OK / no ConnectID'); return cleanup(null, connectId ?? null, false); }

  // ---- dial-back: its plaintext b4 ----
  let dial;
  try { dial = await withTimeout(dialPromise, STEP_MS, 'dial-back'); } catch (e) { stop(e.message); return cleanup(null, connectId, false); }
  for (let i = 0; i < 20 && dial.rx.length < 95; i++) await sleep(100);
  dial.sock.removeListener('data', dial.collect);
  const first = readFrames(dial.rx).frames[0];
  const subId = first?.header?.[0] === 0xb4 ? first.header.readUInt32LE(24) : null;
  say(`dial-back from :${dial.port}, ${dial.rx.length} B; first frame ${first ? `cmd=0x${first.header[0].toString(16)} header=${first.header.toString('hex')}` : 'none'}; [24..27]=${subId}`);
  if (!first || first.header[0] !== 0xb4 || String(subId) !== String(connectId)) { stop('dial-back first frame is not the b4 with our ConnectID'); return cleanup(dial.sock, connectId, false); }
  const leftover = dial.rx.subarray(32 + first.payload.length);

  // ---- the encrypted handshake (the only new part) ----
  let sub;
  try {
    sub = await openEncryptedSubLink({ sock: dial.sock, leftover, sessionId: main.s.sessionId, connectId, say, stepMs: STEP_MS });
  } catch (e) { stop(e.message); return cleanup(dial.sock, connectId, false); }
  if (mainClosed) { stop('main session closed'); return cleanup(sub.tlsSock, connectId, false); }

  // ---- Monitor.General (as E-V5) ----
  const keep = setInterval(() => { try { const h = Buffer.alloc(32); h[0] = 0xa1; sub.tlsSock.write(h); } catch { /* ignore */ } }, 5000);
  let mon;
  try { mon = await withTimeout(main.s.f4(monitor({ channel: CHANNEL, stream: STREAM, connectionId: connectId, start: true })), STEP_MS, 'monitor start'); } catch (e) { clearInterval(keep); stop(e.message); return cleanup(sub.tlsSock, connectId, false); }
  say(`Monitor.General state:1 -> ${JSON.stringify(mon)}`);
  if (!isOk(mon)) { clearInterval(keep); stop('monitor not OK'); return cleanup(sub.tlsSock, connectId, true); }
  const t0 = Date.now();
  for (let i = 0; i < 50 && !sub.media.bcFrames; i++) await sleep(100);
  if (!sub.media.bcFrames) { clearInterval(keep); stop(`no bc frames inside TLS within 5 s (wire ${JSON.stringify(sub.wire)})`); return cleanup(sub.tlsSock, connectId, true); }
  say(`first bc (decrypted) after ${sub.media.firstMediaAt - t0} ms; counting for ${MEDIA_MS / 1000} s`);
  for (let s = 10; s <= MEDIA_MS / 1000; s += 10) {
    await sleep(10_000);
    say(`t+${s}s bc=${sub.media.bcFrames} bcBytes=${sub.media.bcBytes} packets=${sub.media.packets} | wire=${JSON.stringify({ ...sub.wire, firstHex: undefined })}`);
    if (mainClosed || sub.tlsSock.destroyed) { clearInterval(keep); stop('a session dropped during media'); return cleanup(sub.tlsSock, connectId, true); }
  }
  clearInterval(keep);
  const w = sub.wire;
  say(`WIRE (ciphertext as received on TCP): ${w.bytes} B; TLS records ${JSON.stringify(w.records)}; non-TLS record header: ${w.badRecord ?? 'none'}; "CPAV" markers on the wire: ${w.cpavHits}; HEVC VPS start codes on the wire: ${w.vpsHits}; first bytes ${w.firstHex}`);
  say(`DECRYPTED: ${sub.media.bcFrames} bc frames, ${sub.media.bcBytes} B, ${sub.media.packets} CPAV packets; other frames ${JSON.stringify(sub.media.otherFrames)}; parse error ${sub.media.parseError ?? 'none'}`);
  const k = sub.media.keyframe;
  if (k) say(`first keyframe: codec=${k.codec} ${k.width}x${k.height} fps=${k.fps} ${k.data.length}B NAL [${nalTypes(k.data)}]`);
  const encrypted = w.cpavHits === 0 && w.vpsHits === 0 && !w.badRecord && w.records[23] > 0;
  const valid = k && nalTypes(k.data)[0] === 32 && sub.media.parseError === null;
  outcome = encrypted && valid ? 'SUCCESS (encrypted on the wire, valid CPAV/HEVC after decryption)' : `DONE but checks failed: encrypted=${encrypted} valid=${!!valid}`;
  await cleanup(sub.tlsSock, connectId, true);
}

try { await run(); } catch (e) { outcome = `ERROR: ${e.message}`; say(outcome); try { if (main && !mainClosed) await cleanup(null, null, false); } catch { /* ignore */ } } finally {
  say(`CERT fingerprints (main first, then sub-link): ${JSON.stringify(certSeen)}; identical=${certSeen.length > 1 && certSeen.every((f) => f === certSeen[0])}`);
  say(`OUTCOME: ${outcome}; inbound connections after main: ${inbound.length}`);
  server.close();
  for (const e of inbound) e.sock.destroy();
  say('listener stopped');
  await sleep(300);
  logStream.end();
  setTimeout(() => process.exit(0), 300);
}
