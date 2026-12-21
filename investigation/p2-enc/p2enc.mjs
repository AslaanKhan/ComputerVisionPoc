// P2 encrypted live test (approved, ONE run): CP Plus live video over Auto Connect through the
// app's own code (autoconnect.js + sub-links.js + sub-link-tls.js + media.js + live-video.js)
// with ENCRYPTED sub-links (the app's default). Listens on :7000 only for this run.
// Streams: Meeting Room 1 sub ("202") ~60 s, then Director Cabin 2 main ("101") added for ~60 s
// together; at most 2 at once. Stops at the first deviation; no retries, no variants.
// Wire proof: every sub-link's raw TCP bytes are checked: inbound = exactly one plaintext f4
// (the ack answer) then TLS records only, no "CPAV" marker and no HEVC VPS start code; outbound
// = one plaintext f4 (our ack) then TLS records only.
// Credentials from NVR_USER/NVR_PASS only; never printed. No video or pictures are written.
import fs from 'node:fs';
import http from 'node:http';
import { Duplex } from 'node:stream';
const SRC = 'file:///C:/Users/arsla/Desktop/New%20folder/nvr-viewer/src/cpplus/';
const { createAutoConnectServer } = await import(`${SRC}autoconnect.js`);
const { createCpplusManager } = await import(`${SRC}manager.js`);
const { createSubLinkRegistry } = await import(`${SRC}sub-links.js`);
const { createCpplusVideo } = await import(`${SRC}live-video.js`);
const { openLiveStream } = await import(`${SRC}media.js`);

const LOG = process.argv[2];
const logStream = fs.createWriteStream(LOG);
const say = (s) => { const l = `[${new Date().toISOString()}] ${s}`; process.stdout.write(`${l}\n`); logStream.write(`${l}\n`); };
const logger = { info: (m) => say(`app info: ${m}`), warn: (m) => say(`app WARN: ${m}`), error: (m) => say(`app ERROR: ${m}`) };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** The certificate seen on both links in E-V6 (video-options.md §10.4), pre-pinned. */
const PIN = process.env.P2ENC_PIN || '89198f8e80b3e3c0f363dbe5d33327c32cfaeec1f3923e4c90897df8ad2c4b29';
/** Overrides for the offline dry run against the loopback mock only. */
const PORT = Number(process.env.P2ENC_PORT || 7000);
const HOLD_S = Number(process.env.P2ENC_HOLD_S || 60);
let nvrRecord = Object.freeze({
  id: 'abcdef02', updatedAt: 'p2-enc', name: 'CP Plus (Auto Connect, encrypted)', vendor: 'cpplus', host: '',
  registrationId: 'NVR001', username: process.env.NVR_USER, password: process.env.NVR_PASS, tlsPin: PIN,
});
if (!nvrRecord.username || !nvrRecord.password) { say('missing NVR_USER/NVR_PASS'); process.exit(1); }

const CPAV = Buffer.from('CPAV', 'latin1');
const VPS = Buffer.from([0x00, 0x00, 0x01, 0x40, 0x01]);
const count = (buf, pat) => { let n = 0; for (let i = buf.indexOf(pat); i >= 0; i = buf.indexOf(pat, i + 1)) n++; return n; };

/** One direction of a sub-link: one plaintext f4 frame, then TLS records only. */
function createDirectionScan() {
  const s = { bytes: 0, plainHeader: '', plainLen: -1, records: { 20: 0, 21: 0, 22: 0, 23: 0 }, badRecord: null, cpav: 0, vps: 0 };
  let plain = Buffer.alloc(0); let plainDone = false; let need = 0; let head = Buffer.alloc(0); let tail = Buffer.alloc(0);
  const walk = (d) => {
    const win = Buffer.concat([tail, d]);
    s.cpav += count(win, CPAV); s.vps += count(win, VPS);
    tail = Buffer.from(win.subarray(Math.max(0, win.length - 4)));
    let off = 0;
    while (off < d.length) {
      if (need > 0) { const k = Math.min(need, d.length - off); need -= k; off += k; continue; }
      const k = Math.min(5 - head.length, d.length - off);
      head = Buffer.concat([head, d.subarray(off, off + k)]); off += k;
      if (head.length < 5) break;
      if (!(head[0] in s.records) || head[1] !== 0x03) s.badRecord ??= head.toString('hex'); else s.records[head[0]]++;
      need = head.readUInt16BE(3); head = Buffer.alloc(0);
    }
  };
  return {
    stats: s,
    push(d) {
      s.bytes += d.length;
      if (plainDone) { walk(d); return; }
      plain = Buffer.concat([plain, d]);
      if (plain.length < 32) return;
      const total = 32 + plain.readUInt32LE(4);
      if (plain.length < total) return;
      s.plainHeader = plain.subarray(0, 8).toString('hex'); s.plainLen = total; plainDone = true;
      const rest = plain.subarray(total); plain = Buffer.alloc(0);
      if (rest.length) walk(rest);
    },
  };
}

/** Wraps a sub-link socket so both directions of its raw bytes are scanned (the app sees a Duplex). */
const wire = new Map(); // connectId -> { in, out }
function tapSocket(sock, connectId) {
  const scan = { in: createDirectionScan(), out: createDirectionScan() };
  wire.set(connectId, scan);
  const tap = new Duplex({
    read() { sock.resume(); },
    write(chunk, _e, cb) { scan.out.push(chunk); sock.write(chunk, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  tap.remoteAddress = sock.remoteAddress;
  sock.on('data', (d) => { scan.in.push(d); if (!tap.push(d)) sock.pause(); });
  sock.on('end', () => tap.push(null));
  sock.on('error', (e) => tap.destroy(e));
  sock.on('close', () => { say(`sub-link ${connectId} raw socket closed (in ${sock.bytesRead} B, out ${sock.bytesWritten} B)`); tap.destroy(); });
  return tap;
}

const sessions = createCpplusManager({ timeoutMs: 10_000, logger });
const registry = createSubLinkRegistry();
const subLinks = Object.freeze({
  expect: (e) => {
    say(`waiting for sub-link ConnectID ${e.connectId} (from ${e.remoteAddress})`);
    return registry.expect(e).then((sock) => tapSocket(sock, e.connectId));
  },
  offer: (l) => {
    const r = registry.offer(l);
    say(`SUB-LINK dial-back ConnectID ${l.connectId} "${l.registrationId}" from ${l.socket.remoteAddress}:${l.socket.remotePort} -> ${r}`);
    return r;
  },
  get pending() { return registry.pending; },
});
const stats = new Map();
const lives = [];
const openStream = async (opts) => {
  const live = await openLiveStream(opts);
  const st = { packets: 0, bytes: 0, keyframe: null, closedErr: null };
  stats.set(`${opts.channel}/${opts.stream}`, st);
  live.on('packet', (p) => { st.packets += 1; st.bytes += p.dhav.length; if (p.keyframe && !st.keyframe) st.keyframe = p; });
  live.once('close', (err) => { st.closedErr = err?.message ?? 'stopped'; });
  lives.push(live);
  say(`stream ch ${opts.channel} stream ${opts.stream} started (Monitor.General OK)`);
  return live;
};
const store = {
  get: (id) => (id === nvrRecord.id ? nvrRecord : null),
  list: () => [nvrRecord],
  pinTls: async (_id, fp) => { say(`store.pinTls called (${fp.slice(0, 8)}…); unexpected with a preset pin`); nvrRecord = Object.freeze({ ...nvrRecord, tlsPin: fp }); return nvrRecord; },
};
const video = createCpplusVideo({ store, cpplus: sessions, subLinks, openStream, maxStreams: 2, startGapMs: 1000, idleMs: 1000, subLinkTls: true, logger });
const listener = createAutoConnectServer({ port: PORT, host: PORT === 7000 ? '0.0.0.0' : '127.0.0.1', store, sessions, subLinks, timeoutMs: 10_000, logger });

let outcome = 'not started';
const viewers = [];
function watch(streamId) {
  const url = new URL(video.liveSource(nvrRecord.id, streamId).slice('ffmpeg:'.length).split('#')[0]);
  return new Promise((resolve) => {
    const v = { streamId, status: 0, bytes: 0, req: null };
    v.req = http.get(url, (res) => {
      v.status = res.statusCode;
      say(`viewer ${streamId}: HTTP ${res.statusCode} ${res.headers['content-type'] ?? ''}`);
      res.on('data', (d) => { v.bytes += d.length; });
      res.on('error', () => {});
      resolve(v);
    });
    v.req.on('error', (e) => { if (!v.status) { say(`viewer ${streamId}: ${e.message}`); resolve(v); } });
    viewers.push(v);
  });
}

const nals = (data) => {
  const out = [];
  for (let i = 0; i + 4 < data.length && out.length < 12; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) { out.push((data[i + 3] >> 1) & 0x3f); i += 3; }
  }
  return out;
};
const keyframeOk = (kf) => { const n = kf ? nals(kf.data) : []; return n[0] === 32 && n[1] === 33 && n[2] === 34 && n.includes(19); };

/** Logs the state; returns a deviation, or '' when all is as expected. */
function check(label, { requireFrames = true } = {}) {
  let deviation = '';
  for (const [k, st] of stats) {
    const kf = st.keyframe;
    say(`${label} ch/stream ${k}: ${st.packets} packets, ${st.bytes} DHAV B${kf ? `; first keyframe ${kf.codec} ${kf.width}x${kf.height} fps=${kf.fps} ${kf.data.length}B NAL ${JSON.stringify(nals(kf.data))}` : '; no keyframe yet'}${st.closedErr ? `; CLOSED: ${st.closedErr}` : ''}`);
    if (st.closedErr && st.closedErr !== 'stopped' && !deviation) deviation = `stream ${k} closed: ${st.closedErr}`;
    if (requireFrames && (!st.packets || !keyframeOk(kf)) && !deviation) deviation = `stream ${k}: no frames or invalid keyframe`;
  }
  for (const [id, sc] of wire) {
    say(`${label} wire ${id} IN ${JSON.stringify(sc.in.stats)} | OUT ${JSON.stringify(sc.out.stats)}`);
    for (const [dir, s] of [['in', sc.in.stats], ['out', sc.out.stats]]) {
      if (deviation) break;
      if (s.badRecord) deviation = `wire ${id} ${dir}: non-TLS record header ${s.badRecord}`;
      else if (s.cpav || s.vps) deviation = `wire ${id} ${dir}: plaintext media markers on the wire (CPAV ${s.cpav}, VPS ${s.vps})`;
      else if (s.plainLen > 0 && !s.plainHeader.startsWith('f4')) deviation = `wire ${id} ${dir}: plaintext frame is not f4 (${s.plainHeader})`;
    }
  }
  return deviation;
}

async function hold(seconds, label) {
  for (let t = 10; t <= seconds; t += 10) {
    await sleep(10_000);
    const d = check(`${label} t+${t}s`);
    if (d) return d;
  }
  return '';
}

async function stopViewer(v) {
  say(`STOP viewer ${v.streamId}`);
  v.req.destroy();
  for (let i = 0; i < 100 && video.status().some((s) => s.key.endsWith(`:${v.streamId}`)); i++) await sleep(100);
  await sleep(1500);
}

async function run() {
  await listener.start();
  await video.start();
  say(`listening on :${PORT}; waiting up to 60 s for the recorder to register`);
  let session = null;
  for (let i = 0; i < 600 && !session; i++) { await sleep(100); session = sessions.registeredSession('NVR001'); }
  if (!session) { outcome = 'STOP: no registration in 60 s'; return null; }
  say(`registered: session=${session.sessionId} triesLeft=${session.triesLeft} from ${session.remoteAddress}; main cert ${session.peerFingerprint === PIN ? 'matches the pin' : 'DIFFERS'}`);
  if (session.triesLeft !== null && session.triesLeft < 3) { outcome = 'STOP: tries left < 3'; return session; }
  const f4 = session.f4.bind(session);
  session.f4 = async (fields) => {
    say(`main f4 >> ${JSON.stringify(fields)}`);
    const r = await f4(fields).catch((e) => { say(`main f4 !! ${e.message}`); throw e; });
    say(`main f4 << ${JSON.stringify(r)}`);
    return r;
  };
  session.on('close', () => say('MAIN SESSION CLOSED'));

  const a = await watch('202'); // Meeting Room 1, sub
  if (a.status !== 200) { outcome = `STOP: Meeting Room 1 sub answered ${a.status}`; return session; }
  let d = await hold(HOLD_S, 'A');
  if (d) { outcome = `STOP: ${d}`; return session; }
  const b = await watch('101'); // Director Cabin 2, main
  if (b.status !== 200) { outcome = `STOP: Director Cabin 2 main answered ${b.status}`; return session; }
  d = await hold(HOLD_S, 'A+B');
  if (d) { outcome = `STOP: ${d}`; return session; }
  await stopViewer(a);
  await stopViewer(b);
  d = check('final', { requireFrames: true });
  const stopsClean = [...stats.values()].every((st) => st.closedErr === 'stopped');
  outcome = d ? `STOP: ${d}` : (stopsClean ? 'SUCCESS' : 'PARTIAL: a stream did not end by our stop');
  return session;
}

let session = null;
try { session = await run(); } catch (e) { outcome = `ERROR: ${e.message}`; say(outcome); }
finally {
  for (const v of viewers) v.req?.destroy();
  await video.stop().catch((e) => say(`video stop: ${e.message}`));
  check('after stop', { requireFrames: false });
  say(`sub-links still awaited: ${subLinks.pending}`);
  if (session && !session.closed) await session.rpc('global.logout', null).then(() => say('logout OK'), (e) => say(`logout: ${e.message}`));
  sessions.stop();
  listener.stop();
  say(`OUTCOME: ${outcome}; listener stopped`);
  await sleep(300);
  logStream.end();
  setTimeout(() => process.exit(0), 300);
}
