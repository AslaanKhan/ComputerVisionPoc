// P2 live test (approved, ONE run): CP Plus live video over Auto Connect through the app's own
// code (autoconnect.js + sub-links.js + media.js + live-video.js). Listens on :7000 only for
// this run. Streams: Meeting Room 1 sub ("202"), then Director Cabin 2 main ("101"), at most 2
// at once, each ~60 s. Stops at the first deviation; no retries, no variants. Credentials from
// NVR_USER/NVR_PASS only; never printed. No video or pictures are written anywhere.
import fs from 'node:fs';
import http from 'node:http';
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
const NVR = Object.freeze({
  id: 'abcdef01', updatedAt: 'p2-live', name: 'CP Plus (Auto Connect)', vendor: 'cpplus', host: '',
  registrationId: 'NVR001', username: process.env.NVR_USER, password: process.env.NVR_PASS,
});
if (!NVR.username || !NVR.password) { say('missing NVR_USER/NVR_PASS'); process.exit(1); }

const sessions = createCpplusManager({ timeoutMs: 10_000, logger });
const registry = createSubLinkRegistry();
const subLinks = Object.freeze({
  expect: (e) => { say(`waiting for sub-link ConnectID ${e.connectId} (from ${e.remoteAddress})`); return registry.expect(e); },
  offer: (l) => {
    const r = registry.offer(l);
    say(`SUB-LINK dial-back ConnectID ${l.connectId} "${l.registrationId}" from ${l.socket.remoteAddress}:${l.socket.remotePort} -> ${r}`);
    if (r === 'taken') l.socket.once('close', () => say(`sub-link ${l.connectId} closed (by ${l.socket.destroyed ? 'either side' : 'recorder'})`));
    return r;
  },
  get pending() { return registry.pending; },
});
const stats = new Map(); // ConnectID -> { packets, bytes, key }
const openStream = async (opts) => {
  const live = await openLiveStream(opts);
  const id = live.constructor.name; // label only
  const st = { packets: 0, bytes: 0, keyframe: null, first: 0 };
  stats.set(`${opts.channel}/${opts.stream}`, st);
  live.on('packet', (p) => {
    st.packets += 1; st.bytes += p.dhav.length;
    if (!st.first) st.first = Date.now();
    if (p.keyframe && !st.keyframe) st.keyframe = p;
  });
  say(`stream ${id} ch ${opts.channel} stream ${opts.stream} started`);
  return live;
};
const store = { get: (id) => (id === NVR.id ? NVR : null), list: () => [NVR] };
const video = createCpplusVideo({ store, cpplus: sessions, subLinks, openStream, maxStreams: 2, startGapMs: 1000, idleMs: 1000, logger });
const listener = createAutoConnectServer({ port: 7000, host: '0.0.0.0', store, sessions, subLinks, timeoutMs: 10_000, logger });

let outcome = 'not started';
const viewers = [];
function watch(streamId) {
  const url = new URL(video.liveSource(NVR.id, streamId).slice('ffmpeg:'.length).split('#')[0]);
  return new Promise((resolve) => {
    const v = { streamId, status: 0, bytes: 0, req: null, ended: false };
    v.req = http.get(url, (res) => {
      v.status = res.statusCode;
      say(`viewer ${streamId}: HTTP ${res.statusCode} ${res.headers['content-type'] ?? ''}`);
      res.on('data', (d) => { v.bytes += d.length; });
      res.on('end', () => { v.ended = true; });
      res.on('error', () => {});
      resolve(v);
    });
    v.req.on('error', (e) => { if (!v.status) { say(`viewer ${streamId}: ${e.message}`); resolve(v); } });
    viewers.push(v);
  });
}

function nals(data) {
  const out = [];
  for (let i = 0; i + 4 < data.length && out.length < 12; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) { out.push((data[i + 3] >> 1) & 0x3f); i += 3; }
  }
  return out;
}

const report = (label) => {
  for (const [k, st] of stats) {
    const kf = st.keyframe;
    say(`${label} ch/stream ${k}: ${st.packets} packets, ${st.bytes} DHAV bytes${kf ? `; first keyframe ${kf.codec} ${kf.width}x${kf.height} fps=${kf.fps} ${kf.data.length}B NAL ${JSON.stringify(nals(kf.data))}` : '; no keyframe'}`);
  }
  for (const v of viewers) say(`${label} viewer ${v.streamId}: HTTP ${v.status}, ${v.bytes} bytes to the reader`);
};

async function stopViewer(v, session) {
  say(`STOP viewer ${v.streamId}`);
  v.req.destroy();
  for (let i = 0; i < 100 && video.status().some((s) => s.key.endsWith(`:${v.streamId}`)); i++) await sleep(100);
  await sleep(1500); // the stop's answers and the recorder's close of the sub-link
  if (!session || session.listenerCount('close') === 0) say('main session state unknown');
}

async function run() {
  await new Promise((r, j) => { listener.start().then(r, j); });
  await video.start();
  say('listening on :7000 (classifying dials); waiting up to 60 s for the recorder to register');
  let session = null;
  for (let i = 0; i < 600 && !session; i++) { await sleep(100); session = sessions.registeredSession('NVR001'); }
  if (!session) { outcome = 'STOP: no registration in 60 s'; return null; }
  say(`registered: session=${session.sessionId} triesLeft=${session.triesLeft} from ${session.remoteAddress}`);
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
  await sleep(30_000);
  report('t+30s');
  const b = await watch('101'); // Director Cabin 2, main
  if (b.status !== 200) { outcome = `STOP: Director Cabin 2 main answered ${b.status}`; await stopViewer(a, session); return session; }
  await sleep(30_000);
  report('t+60s');
  await stopViewer(a, session);
  await sleep(28_000);
  report('t+90s');
  await stopViewer(b, session);
  report('final');
  outcome = viewers.every((v) => v.status === 200 && v.bytes > 0) ? 'SUCCESS' : 'PARTIAL';
  return session;
}

let session = null;
try { session = await run(); }
catch (e) { outcome = `ERROR: ${e.message}`; say(outcome); }
finally {
  for (const v of viewers) v.req?.destroy();
  await video.stop().catch((e) => say(`video stop: ${e.message}`));
  say(`sub-links still awaited: ${subLinks.pending}`);
  if (session) {
    await session.rpc('global.logout', null).then(() => say('logout OK'), (e) => say(`logout: ${e.message}`));
  }
  sessions.stop();
  listener.stop();
  say(`OUTCOME: ${outcome}; listener stopped`);
  await sleep(300);
  logStream.end();
  setTimeout(() => process.exit(0), 300);
}
