// E-V5 (approved, ONE attempt): over the recorder's Auto Connect session, send ONLY the
// Dahua-SDK-observed "AddObject Dahua.Device.Network.RegSubLink.Port" request, then follow the
// observed flow (video-options.md §8.2) with every stop condition. No variants, no retries.
// Listens on :7000 (the recorder already dials 192.168.1.35:7000); accepts only 192.168.1.5.
// Credentials from env only; nothing secret is logged. No video is written to disk.
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CpplusSession } from '../../nvr-viewer/src/cpplus/session.js';
import { buildF4, ackSubChannel, monitor, isOk } from '../../nvr-viewer/src/cpplus/f4.js';
import { createSubChannelParser, MEDIA_CMD } from '../../nvr-viewer/src/cpplus/cpav.js';
import { readFrames } from '../../nvr-viewer/src/cpplus/protocol.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NVR_IP = '192.168.1.5';
const PORT = 7000;
const CHANNEL = 1; // Meeting Room 1 (0-based index 1)
const STREAM = 1;  // sub stream
const STEP_MS = 5000;
const MEDIA_MS = 10_000;
const LOG = path.join(HERE, `ev5-${new Date().toISOString().replace(/[:.]/g, '-')}.log`);
const logStream = fs.createWriteStream(LOG);
const say = (s) => { const l = `[${new Date().toISOString()}] ${s}`; console.log(l); logStream.write(`${l}\n`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const withTimeout = (p, ms, what) => Promise.race([p, sleep(ms).then(() => { throw new Error(`timeout: ${what}`); })]);
const plain = (a) => String(a).replace(/^::ffff:/, '');

let main = null;          // CpplusSession on the registration socket
let mainRaw = Buffer.alloc(0);
const inbound = [];       // later connections from the recorder: { sock, rx, at }
let waitingDial = null;   // resolver for the next inbound connection
let outcome = 'not started';

const server = net.createServer((sock) => {
  const from = plain(sock.remoteAddress);
  if (from !== NVR_IP) { say(`reject connection from ${from}`); sock.destroy(); return; }
  if (!main) {
    say(`MAIN registration connection from ${from}:${sock.remotePort}`);
    const s = new CpplusSession({ timeoutMs: 10_000 });
    sock.on('data', (d) => { if (mainRaw.length < 200) mainRaw = Buffer.concat([mainRaw, d]).subarray(0, 200); });
    const ready = s.open(sock, { awaitRegistration: true });
    ready.catch(() => {}); // awaited in run(); avoid an unhandled rejection before that
    main = { s, sock, ready };
    return;
  }
  const entry = { sock, rx: Buffer.alloc(0), at: Date.now(), port: sock.remotePort };
  say(`INBOUND #${inbound.length + 1} from ${from}:${sock.remotePort} (main is ${main.sock.remotePort}); staying silent`);
  sock.on('data', (d) => { entry.rx = Buffer.concat([entry.rx, d]); entry.onData?.(d); });
  sock.on('close', () => say(`inbound ${entry.port} closed`));
  sock.on('error', (e) => say(`inbound ${entry.port} error ${e.message}`));
  inbound.push(entry);
  waitingDial?.(entry);
});

async function cleanup(sub, connectId, monitorStarted) {
  try {
    if (monitorStarted) {
      const r = await withTimeout(main.s.f4(monitor({ channel: CHANNEL, stream: STREAM, connectionId: connectId, start: false })), STEP_MS, 'monitor stop');
      say(`Monitor.General state:0 -> ${JSON.stringify(r)}`);
    }
    if (connectId) {
      const r = await withTimeout(main.s.f4({ Method: 'DeleteObject', ParameterName: 'Dahua.Device.Network.ControlConnection.Passive', ConnectionID: connectId }), STEP_MS, 'DeleteObject');
      say(`DeleteObject -> ${JSON.stringify(r)}`);
    }
  } catch (e) { say(`cleanup step: ${e.message}`); }
  try { sub?.destroy(); } catch { /* ignore */ }
  try { await withTimeout(main.s.rpc('global.logout', null), STEP_MS, 'logout'); say('logout OK'); } catch (e) { say(`logout: ${e.message}`); }
  main.s.close();
}

async function run() {
  await new Promise((r) => server.listen(PORT, '0.0.0.0', r));
  say(`listening on :${PORT}; waiting for the recorder's Auto Connect dial (up to 60 s)`);
  for (let attempt = 1; ; attempt++) {
    for (let i = 0; i < 60 && !main; i++) await sleep(1000);
    if (!main) { outcome = 'no registration dial'; return; }
    try { await withTimeout(main.ready, 15_000, 'preamble/TLS'); break; }
    catch (e) {
      say(`registration attempt ${attempt} failed before login (${e.message}); nothing was sent but the preamble`);
      try { main.s.close(); } catch { /* ignore */ }
      main = null; mainRaw = Buffer.alloc(0);
      if (attempt >= 3) { outcome = 'registration failed 3 times'; return; }
    }
  }
  say(`registration id=${main.s.registrationId}; pre-TLS bytes (first 160): ${mainRaw.subarray(0, 160).toString('hex')}`);
  const reg = readFrames(mainRaw.subarray(mainRaw[0] === 0 ? 6 : 0)).frames.find((f) => f.header[0] === 0xb4);
  if (reg) say(`main b4 header: ${reg.header.toString('hex')} (bytes 24..27 = ${reg.header.readUInt32LE(24)})`);
  await main.s.login(process.env.CPPLUS_USER, process.env.CPPLUS_PASS);
  say(`login OK session=${main.s.sessionId} triesLeft=${main.s.triesLeft}`);
  if (main.s.triesLeft !== null && main.s.triesLeft < 3) { outcome = 'abort: tries < 3'; return cleanup(null, null, false); }
  main.s.on('f4', (f) => say(`main unsolicited f4: ${JSON.stringify(f)}`));

  // ---- the ONE new request (bytes as Dahua's SDK sent them) ----
  const req = { Method: 'AddObject', ParameterName: 'Dahua.Device.Network.RegSubLink.Port', Use: 3, IP: '0.0.0.0', Port: 0, Token: '' };
  say(`SEND f4 ${JSON.stringify(req)} (frame ${buildF4({ TransactionID: 'n', ...req }).length - 1}+ bytes)`);
  const dialPromise = new Promise((r) => { waitingDial = r; });
  let reply;
  try { reply = await withTimeout(main.s.f4(req), STEP_MS, 'RegSubLink reply'); }
  catch (e) { outcome = `STOP: ${e.message}`; say(outcome); return cleanup(null, null, false); }
  say(`REPLY ${JSON.stringify(reply)}`);
  if (!isOk(reply)) { outcome = 'STOP: reply not OK'; say(outcome); return cleanup(null, null, false); }
  const connectId = reply.ConnectID ?? reply.ConnectionID;
  if (!connectId) { outcome = 'STOP: no ConnectID in reply'; say(outcome); return cleanup(null, null, false); }

  // ---- dial-back ----
  let dial;
  try { dial = await withTimeout(dialPromise, STEP_MS, 'dial-back'); }
  catch (e) { outcome = `STOP: ${e.message}`; say(outcome); return cleanup(null, connectId, false); }
  say(`DIAL-BACK arrived ${Date.now() - dial.at}ms ago; waiting up to 2 s for its first frame`);
  for (let i = 0; i < 20 && dial.rx.length < 32; i++) await sleep(100);
  say(`dial-back first bytes (${dial.rx.length}): ${dial.rx.subarray(0, 64).toString('hex')}`);
  const sixZero = dial.rx.length >= 6 && dial.rx.subarray(0, 6).equals(Buffer.alloc(6));
  const first = readFrames(dial.rx.subarray(sixZero ? 6 : 0)).frames[0];
  const subId = first?.header?.[0] === 0xb4 ? first.header.readUInt32LE(24) : null;
  say(`first frame: ${first ? `cmd=0x${first.header[0].toString(16)} header=${first.header.toString('hex')} payload=${JSON.stringify(first.payload.toString('latin1').replace(/\0+$/, ''))}` : 'none'}; header[24..27]=${subId} header[28]=${first?.header?.[28]}`);
  if (!first || first.header[0] !== 0xb4 || String(subId) !== String(connectId)) {
    outcome = 'STOP: dial-back first frame is not a b4 carrying the ConnectID'; say(outcome);
    return cleanup(dial.sock, connectId, false);
  }

  // ---- AckSubChannel (plaintext, as the SDK did) ----
  let ackReply = null;
  let bytes = 0; let bcFrames = 0; let packets = 0; let keyframe = null; let firstMediaAt = 0;
  const parser = createSubChannelParser({
    onF4: (f) => { if (!ackReply) ackReply = f; else say(`sub f4: ${JSON.stringify(f)}`); },
    onPacket: (p) => { packets++; if (p.keyframe && !keyframe) keyframe = p; },
  });
  dial.rx = Buffer.alloc(0); // the b4 is consumed; parse only what follows
  dial.onData = (d) => {
    try { parser.push(d); } catch (e) { say(`sub parse: ${e.message}`); }
  };
  // count bc frames/bytes from the raw stream independently of the parser
  let raw = Buffer.alloc(0);
  const prevOnData = dial.onData;
  dial.onData = (d) => {
    prevOnData(d);
    raw = Buffer.concat([raw, d]);
    const { frames, rest } = readFrames(raw);
    raw = Buffer.from(rest);
    for (const f of frames) {
      if (f.header[0] === MEDIA_CMD) { bcFrames++; bytes += f.payload.length; if (!firstMediaAt) firstMediaAt = Date.now(); }
      else if (f.header[0] !== 0xf4) say(`sub frame cmd=0x${f.header[0].toString(16)} len=${f.payload.length}`);
    }
  };
  const ack = ackSubChannel({ sessionId: main.s.sessionId, connectionId: connectId });
  say(`SEND sub-link AckSubChannel ${JSON.stringify(ack)}`);
  dial.sock.write(buildF4(ack));
  for (let i = 0; i < 50 && !ackReply; i++) await sleep(100);
  say(`AckSubChannel reply: ${JSON.stringify(ackReply)}`);
  if (!isOk(ackReply)) { outcome = 'STOP: AckSubChannel not OK'; say(outcome); return cleanup(dial.sock, connectId, false); }

  // ---- Monitor.General on Meeting Room 1, sub stream ----
  const keep = setInterval(() => { try { const h = Buffer.alloc(32); h[0] = 0xa1; dial.sock.write(h); } catch { /* ignore */ } }, 5000);
  let mon;
  try { mon = await withTimeout(main.s.f4(monitor({ channel: CHANNEL, stream: STREAM, connectionId: connectId, start: true })), STEP_MS, 'monitor start'); }
  catch (e) { clearInterval(keep); outcome = `STOP: ${e.message}`; say(outcome); return cleanup(dial.sock, connectId, false); }
  say(`Monitor.General state:1 -> ${JSON.stringify(mon)}`);
  if (!isOk(mon)) { clearInterval(keep); outcome = 'STOP: monitor not OK'; say(outcome); return cleanup(dial.sock, connectId, true); }
  const t0 = Date.now();
  for (let i = 0; i < 50 && !bcFrames; i++) await sleep(100);
  if (!bcFrames) { clearInterval(keep); outcome = 'STOP: no bc bytes within 5 s'; say(outcome); return cleanup(dial.sock, connectId, true); }
  say(`first bc after ${firstMediaAt - t0} ms; counting for ${MEDIA_MS / 1000} s`);
  await sleep(MEDIA_MS);
  clearInterval(keep);
  say(`MEDIA: ${bcFrames} bc frames, ${bytes} bytes, ${packets} CPAV packets in ~${((Date.now() - t0) / 1000).toFixed(1)} s`);
  if (keyframe) {
    say(`first keyframe: codec=${keyframe.codec} ${keyframe.width}x${keyframe.height} fps=${keyframe.fps} data=${keyframe.data.length}B`);
    // No ffmpeg on this PC: structural check of the keyframe's HEVC NAL units instead of a decode.
    const nals = [];
    const d = keyframe.data;
    for (let i = 0; i + 4 < d.length && nals.length < 12; i++) {
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 1) { nals.push((d[i + 3] >> 1) & 0x3f); i += 3; }
    }
    say(`KEYFRAME NAL types (HEVC; 32=VPS 33=SPS 34=PPS 19/20=IDR): [${nals}]`);
  }
  outcome = 'SUCCESS';
  await cleanup(dial.sock, connectId, true);
}

try { await run(); }
catch (e) { outcome = `ERROR: ${e.message}`; say(outcome); try { main?.s.close(); } catch { /* ignore */ } }
finally {
  say(`OUTCOME: ${outcome}; inbound connections after main: ${inbound.length}`);
  server.close();
  for (const e of inbound) e.sock.destroy();
  await sleep(300);
  logStream.end();
  setTimeout(() => process.exit(0), 300);
}
