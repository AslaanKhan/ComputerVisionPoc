// Auto Connect lab listener (experiment E-V2): the NVR dials THIS PC; we find out how to get a
// media sub-connection when we cannot dial the NVR.
//
// Every inbound connection: wait SPEAK_WAIT_MS to see who talks first.
//   - NVR speaks first  -> log it; if it is an f4 AckSubChannel, answer OK and collect media.
//   - NVR stays silent  -> registration socket: preamble, log the pre-TLS frames (be + b4
//     registration), TLS. The first one becomes the MAIN session (login). Later ones are kept
//     as SPARE sockets (no login) so they can be tried as media sub-connections.
// Then runs the experiment list on the main session and logs everything to ac-lab-<stamp>.log.
// Credentials via CPPLUS_USER / CPPLUS_PASS only. Usage: node ac_lab.mjs [port] [runSeconds]
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { proto, f4Frame, parseF4, framedReader, isF4Method, keepAliveFrame } from "./cpplus_lab.mjs";
import { splitTransportFrames, createAvDemuxer } from "./cpav.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2] || 7000);
const RUN_SECONDS = Number(process.argv[3] || 240);
const MY_IP = process.env.LAB_MY_IP || "192.168.1.35";
const SPEAK_WAIT_MS = 600;
const OUT = path.join(HERE, "scratch-video");
fs.mkdirSync(OUT, { recursive: true });
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const logFile = fs.createWriteStream(path.join(HERE, `ac-lab-${stamp}.log`));
const log = (s) => { const line = `[${new Date().toISOString()}] ${s}`; process.stdout.write(line + "\n"); logFile.write(line + "\n"); };
const printable = (b) => b.toString("latin1").replace(/[^\x20-\x7e]/g, ".");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let connSeq = 0;
let main = null;               // { tls, session, wait, ask }
const spares = [];             // registration sockets after TLS, not logged in
const mediaConns = [];         // { id, bytes, file }

// ---------- per-connection handling ----------
const server = net.createServer((sock) => {
  const id = ++connSeq;
  const from = `${sock.remoteAddress}:${sock.remotePort}`;
  log(`conn ${id}: inbound from ${from}`);
  let first = Buffer.alloc(0);
  const onEarly = (d) => { first = Buffer.concat([first, d]); };
  sock.on("data", onEarly);
  sock.on("error", (e) => log(`conn ${id}: error ${e.message}`));
  sock.on("close", () => log(`conn ${id}: closed`));
  setTimeout(() => {
    sock.removeListener("data", onEarly);
    if (first.length) return speaksFirst(id, sock, first);
    return silentRegistration(id, sock);
  }, SPEAK_WAIT_MS);
});

function speaksFirst(id, sock, first) {
  log(`conn ${id}: NVR SPOKE FIRST ${first.length}B hex=${first.subarray(0, 64).toString("hex")} txt=${printable(first.subarray(0, 300))}`);
  if (first[0] === 0xb4) return silentRegistration(id, sock, first); // unprompted registration frame
  attachMediaCollector(id, sock, first, (f4) => {
    if (f4.Method === "GetParameterNames" && /AckSubChannel/.test(f4.ParameterName || "")) {
      const reply = { TransactionID: f4.TransactionID ?? 0, Method: "GetParameterNamesResponse", ParameterName: f4.ParameterName, SessionID: f4.SessionID, ConnectionID: f4.ConnectionID, FaultCode: "OK" };
      sock.write(f4Frame(reply));
      log(`conn ${id}: answered AckSubChannel OK`);
    }
  });
}

function attachMediaCollector(id, stream, initial, onF4) {
  const file = path.join(OUT, `ac-conn${id}.bin`);
  const out = fs.createWriteStream(file);
  const rec = { id, bytes: 0, file, bc: 0 };
  mediaConns.push(rec);
  let buf = Buffer.alloc(0);
  const feed = (d) => {
    out.write(d); rec.bytes += d.length;
    buf = Buffer.concat([buf, d]);
    const { frames, rest } = splitTransportFrames(buf);
    buf = Buffer.from(rest);
    for (const f of frames) {
      if (f.cmd === 0xbc) { rec.bc++; if (rec.bc === 1) log(`conn ${id}: FIRST MEDIA bc frame, payload starts ${printable(f.payload.subarray(0, 8))}`); }
      else if (f.cmd === 0xf4) { const m = parseF4(f.payload); log(`conn ${id}: f4 ${JSON.stringify(m).slice(0, 400)}`); onF4?.(m); }
      else if (f.cmd !== 0xb1) log(`conn ${id}: frame cmd=0x${f.cmd.toString(16)} len=${f.payload.length} hdr=${f.header.toString("hex")}`);
    }
  };
  if (initial?.length) feed(initial);
  stream.on("data", feed);
  stream.on("close", () => out.end());
  const keep = setInterval(() => { try { stream.write(keepAliveFrame()); } catch { /* closed */ } }, 10_000);
  stream.on("close", () => clearInterval(keep));
  return rec;
}

// Pre-TLS frames; skips 6-byte all-zero acks wherever they sit between frames.
function preFrames(buf) {
  const frames = []; let off = 0;
  while (buf.length - off >= 6) {
    if (buf.subarray(off, off + 6).every((b) => b === 0)) { off += 6; continue; }
    if (buf.length - off < 32) break;
    const len = buf.readUInt32LE(off + 4);
    if (buf.length - off < 32 + len) break;
    frames.push({ header: buf.subarray(off, off + 32), payload: buf.subarray(off + 32, off + 32 + len) });
    off += 32 + len;
  }
  return { frames };
}

// Registration socket. `early` = bytes the NVR already sent unprompted (its b4 registration).
async function silentRegistration(id, sock, early = Buffer.alloc(0)) {
  sock.write(proto.PREAMBLE);
  let pre = Buffer.from(early);
  const hasBe = (frames) => frames.some((f) => f.header[0] === 0xbe);
  const hasReg = (frames) => frames.some((f) => f.header[0] === 0xb4);
  const got = await new Promise((resolve) => {
    const done = () => { const { frames } = preFrames(pre); return hasBe(frames) && hasReg(frames) ? frames : null; };
    if (done()) { resolve(done()); return; }
    const timer = setTimeout(() => { sock.removeListener("data", on); resolve(preFrames(pre).frames); }, 2500);
    const on = (d) => { pre = Buffer.concat([pre, d]); const f = done(); if (f) { clearTimeout(timer); sock.removeListener("data", on); resolve(f); } };
    sock.on("data", on);
  });
  for (const f of got) log(`conn ${id}: pre-TLS frame hdr=${f.header.toString("hex")} payload(${f.payload.length})=${f.payload.toString("hex")} | ${printable(f.payload)}`);
  if (!hasBe(got)) { log(`conn ${id}: no be reply to our preamble within 2.5 s (raw ${pre.length}B); closing`); sock.destroy(); return; }
  got[1] = got.find((f) => f.header[0] === 0xb4) ?? got[0];
  sock.pause();
  const t = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  try { await new Promise((res, rej) => { t.once("secureConnect", res); t.once("error", rej); }); }
  catch (e) { log(`conn ${id}: TLS failed ${e.message}`); return; }
  log(`conn ${id}: TLS up (registration id ${proto.parseRegistrationId(got[1].payload)})`);
  // "hold": keep the FIRST registration socket unlogged (future media socket); log in on the next one.
  const holdFirst = process.env.LAB_EXP === "hold" && spares.length === 0 && !main;
  if (!main && !holdFirst) return becomeMain(id, t);
  if (holdFirst) { t.on("data", (d) => log(`conn ${id}: held socket got ${d.length}B ${d.subarray(0, 48).toString("hex")}`)); t.on("close", () => log(`conn ${id}: HELD socket closed`)); }
  spares.push({ id, tls: t, used: false });
  log(`conn ${id}: kept as SPARE registration socket (${spares.length} spare)`);
}

async function becomeMain(id, t) {
  const wait = framedReader(t, (f) => {
    if (f.header[0] === 0xb1) return;
    if (f.header[0] === 0xbc) { onMainMedia(f); return; }
    log(`main other cmd=0x${f.header[0].toString(16)} ${printable(f.payload.subarray(0, 200))}`);
  });
  t.write(proto.realmRequest());
  const realm = proto.parseRealm((await wait(() => true, "realm")).payload);
  const user = process.env.CPPLUS_USER; const pass = process.env.CPPLUS_PASS;
  t.write(proto.loginRequest(user, proto.loginHash(user, pass, realm.realm, realm.random)));
  const reply = await wait(() => true, "login");
  const triesLeft = reply.header[29];
  if (!proto.isLoginOk(reply.header)) { log(`conn ${id}: LOGIN FAILED triesLeft=${triesLeft}; stopping lab`); shutdown(1); return; }
  const session = proto.sessionFromLogin(reply.header);
  log(`conn ${id}: MAIN logged in over Auto Connect, session=${session}, triesLeft=${triesLeft}, ${printable(reply.payload).replace(/\.+/g, " ")}`);
  let tx = 100;
  const ask = async (fields, resp, ms = 6000) => { t.write(f4Frame({ TransactionID: ++tx, ...fields })); return parseF4((await wait(isF4Method(resp), resp, ms)).payload); };
  main = { id, tls: t, session, wait, ask };
  setInterval(() => t.write(keepAliveFrame()), 10_000);
  t.on("close", () => log(`MAIN conn ${id} closed`));
  const run = { same: runSameSocketExperiment, hold: runHoldExperiment, grid: runGridExperiment }[process.env.LAB_EXP] ?? runExperiments;
  run().catch((e) => log(`experiments error: ${e.message}`));
}

// Media (bc frames) arriving on the MAIN registered socket itself.
const mainMedia = { frames: 0, bytes: 0, out: null, file: path.join(OUT, `ac-main-media-${stamp}.bin`) };
function onMainMedia(f) {
  if (!mainMedia.out) { mainMedia.out = fs.createWriteStream(mainMedia.file); log(`MAIN socket: FIRST MEDIA bc frame, payload starts ${printable(f.payload.subarray(0, 8))}`); }
  mainMedia.frames++; mainMedia.bytes += f.header.length + f.payload.length;
  mainMedia.out.write(Buffer.concat([f.header, f.payload]));
}

// Grid of AddObject variants on the registered session, watching for any NVR dial-back.
async function runGridExperiment() {
  const variants = [
    ...[1, 2, 3, 4].map((cp) => ({ ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: cp })),
    { ParameterName: "Dahua.Device.Network.ControlConnection.Active", ConnectProtocol: 0, IP: MY_IP, Port: PORT, ConnectionID: 4242 },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Active", ConnectProtocol: 1, IP: MY_IP, Port: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Active", ServerIP: MY_IP, ServerPort: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Active", Address: MY_IP, Port: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Active" },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Positive", IP: MY_IP, Port: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Initiative", IP: MY_IP, Port: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Reverse", IP: MY_IP, Port: PORT },
    { ParameterName: "Dahua.Device.Network.ControlConnection.Server", IP: MY_IP, Port: PORT },
  ];
  for (const v of variants) {
    const r = await main.ask({ Method: "AddObject", ...v }, "AddObjectResponse", 4000).catch((e) => ({ error: e.message }));
    log(`GRID ${JSON.stringify(v)} -> ${JSON.stringify(r)}`);
    if (r.ConnectionID) {
      const s = await monitor(r.ConnectionID, 1);
      log(`GRID   Monitor start -> ${s.FaultCode ?? JSON.stringify(s)}`);
    }
    await watch("GRID   watch", 3000);
  }
  shutdown(0);
}

// H2 via "hold": the first (held, unlogged) registration socket becomes the media sub-connection
// of the session logged in on the second one.
async function runHoldExperiment() {
  const channel = Number(process.env.LAB_CHANNEL || 0);
  const stream = Number(process.env.LAB_STREAM || 1);
  const seconds = Number(process.env.LAB_SECONDS || 6);
  const add = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse").catch((e) => ({ error: e.message }));
  log(`HOLD 1 AddObject: ${JSON.stringify(add)}`);
  if (!add.ConnectionID) return;
  const rec = await trySpare(add.ConnectionID, channel, stream, seconds);
  log(rec ? `HOLD 2: SUCCESS - media over the held Auto Connect socket (${rec.bytes}B, ${rec.bc} bc frames)` : "HOLD 2: no media on the held socket");
  await sleep(1000);
  shutdown(0);
}

// H4: bind the media to the registered socket we already have (AckSubChannel on the main socket).
async function runSameSocketExperiment() {
  const channel = Number(process.env.LAB_CHANNEL || 0);
  const stream = Number(process.env.LAB_STREAM || 1);
  const seconds = Number(process.env.LAB_SECONDS || 6);
  const add = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse").catch((e) => ({ error: e.message }));
  log(`SAME 1 AddObject: ${JSON.stringify(add)}`);
  if (!add.ConnectionID) return;
  const ack = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: main.session, ConnectionID: add.ConnectionID, Encrypt: 0 }, "GetParameterNamesResponse").catch((e) => ({ error: e.message }));
  log(`SAME 2 AckSubChannel on the main socket: ${JSON.stringify(ack)}`);
  const start = await monitor(add.ConnectionID, 1, channel, stream);
  log(`SAME 3 Monitor.General start ch${channel} stream${stream}: ${JSON.stringify(start)}`);
  await sleep(seconds * 1000);
  log(`SAME 4 media on main socket after ${seconds}s: ${mainMedia.frames} bc frames, ${mainMedia.bytes}B`);
  const stop = await monitor(add.ConnectionID, 0, channel, stream);
  log(`SAME 5 stop: ${JSON.stringify(stop)}`);
  await sleep(1500);
  const probe = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse").catch((e) => ({ error: e.message }));
  log(`SAME 6 main session still answers f4 after the stream: ${JSON.stringify(probe).slice(0, 200)}`);
  mainMedia.out?.end(() => demuxMainMedia(channel, stream));
}

function demuxMainMedia(channel, stream) {
  if (!mainMedia.frames) return;
  const { frames } = splitTransportFrames(fs.readFileSync(mainMedia.file));
  const d = createAvDemuxer();
  const v = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => d.push(f.payload)).filter((p) => p.type === 0xfd || p.type === 0xfc);
  const i = v.findIndex((p) => p.type === 0xfd);
  if (i < 0) { log("main-socket media: no I-frame"); return; }
  const es = path.join(OUT, `ac-main-ch${channel}-s${stream}.h265`);
  fs.writeFileSync(es, Buffer.concat(v.slice(i).map((p) => p.data)));
  log(`main-socket media: ${v.length} video packets (${v[i].ext.codec} ${v[i].ext.width}x${v[i].ext.height}) -> ${es}`);
}

// ---------- experiments ----------
const monitor = (connId, state, channel = 0, stream = 1) => main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel, state, ConnectionID: connId, stream, specifictype: 0 }, "GetParameterNamesResponse").catch((e) => ({ error: e.message }));
const mediaBytes = () => mediaConns.reduce((n, r) => n + r.bytes, 0);

async function watch(label, ms) {
  const c0 = connSeq; const m0 = mediaBytes();
  await sleep(ms);
  log(`${label}: ${connSeq - c0} new inbound conn(s), media bytes +${mediaBytes() - m0}, spares=${spares.filter((s) => !s.used).length}`);
  return { newConns: connSeq - c0, media: mediaBytes() - m0 };
}

async function trySpare(connId, channel, stream, seconds) {
  const spare = spares.find((s) => !s.used);
  if (!spare) return false;
  spare.used = true;
  log(`EXP spare: using registration conn ${spare.id} as sub-connection for ConnectionID ${connId}`);
  const rec = attachMediaCollector(spare.id, spare.tls);
  spare.tls.write(f4Frame({ TransactionID: 0, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: main.session, ConnectionID: connId, Encrypt: 0 }));
  await sleep(1500);
  log(`EXP spare: start -> ${JSON.stringify(await monitor(connId, 1, channel, stream))}`);
  await sleep(seconds * 1000);
  log(`EXP spare: stop -> ${JSON.stringify(await monitor(connId, 0, channel, stream))}; conn ${spare.id} got ${rec.bytes}B, ${rec.bc} bc frames`);
  return rec.bc > 0 ? rec : false;
}

async function runExperiments() {
  log("EXP 0: observe 8 s for extra registrations while the main session is up");
  await watch("EXP 0", 8000);

  log("EXP 1: AddObject Passive on the registered session");
  const add = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse").catch((e) => ({ error: e.message }));
  log(`EXP 1 reply: ${JSON.stringify(add)}`);
  await watch("EXP 1", 5000);

  if (add.ConnectionID) {
    log("EXP 2: Monitor.General start (ch0 sub) with that ConnectionID; watch for a dial-back");
    log(`EXP 2 start: ${JSON.stringify(await monitor(add.ConnectionID, 1))}`);
    await watch("EXP 2", 8000);
    if (!mediaConns.some((r) => r.bc > 0)) {
      log(`EXP 2 stop: ${JSON.stringify(await monitor(add.ConnectionID, 0))}`);
      const ok = await trySpare(add.ConnectionID, 0, 1, 5);
      if (ok) log("EXP 2b: SPARE registration socket carried media");
    }
  }

  if (!mediaConns.some((r) => r.bc > 0)) {
    for (const name of ["Active", "Passive"]) {
      log(`EXP 3: AddObject ${name} with IP/Port of this PC`);
      const r = await main.ask({ Method: "AddObject", ParameterName: `Dahua.Device.Network.ControlConnection.${name}`, ConnectProtocol: 0, IP: MY_IP, Port: PORT }, "AddObjectResponse").catch((e) => ({ error: e.message }));
      log(`EXP 3 ${name} reply: ${JSON.stringify(r)}`);
      if (r.ConnectionID) { log(`EXP 3 start: ${JSON.stringify(await monitor(r.ConnectionID, 1))}`); }
      await watch(`EXP 3 ${name}`, 6000);
      if (r.ConnectionID && !mediaConns.some((m) => m.bc > 0)) log(`EXP 3 stop: ${JSON.stringify(await monitor(r.ConnectionID, 0))}`);
    }
  }
  log("experiments done; listener keeps running until the time limit");
}

function shutdown(code = 0) {
  for (const r of mediaConns) {
    if (!r.bc) continue;
    try {
      const { frames } = splitTransportFrames(fs.readFileSync(r.file));
      const d = createAvDemuxer();
      const v = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => d.push(f.payload)).filter((p) => p.type === 0xfd || p.type === 0xfc);
      const i = v.findIndex((p) => p.type === 0xfd);
      if (i >= 0) { fs.writeFileSync(r.file.replace(/\.bin$/, ".h265"), Buffer.concat(v.slice(i).map((p) => p.data))); log(`conn ${r.id}: ${v.length} video packets, ext=${JSON.stringify(v[i].ext)} -> ${r.file.replace(/\.bin$/, ".h265")}`); }
    } catch (e) { log(`demux ${r.id}: ${e.message}`); }
  }
  log("shutting down lab listener");
  logFile.end(() => process.exit(code));
}

server.listen(PORT, "0.0.0.0", () => log(`Auto Connect lab listening on 0.0.0.0:${PORT} for ${RUN_SECONDS}s`));
setTimeout(() => shutdown(0), RUN_SECONDS * 1000);
