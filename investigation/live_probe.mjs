// Live-view probe: reproduce KVMS Pro's live view in pure Node, against OUR OWN NVR on the LAN.
// Flow (from the KVMS capture, see video-plan.md):
//   main:  preamble + TLS + login (one attempt only; aborts on failure)
//   main:  f4 AddObject  Dahua.Device.Network.ControlConnection.Passive  -> ConnectionID
//   sub:   NEW plaintext TCP to the same port, f4 GetParameterNames ...AckSubChannel
//          (SessionID, ConnectionID, Encrypt:0)                         -> FaultCode:OK
//   main:  f4 GetParameterNames Dahua.Device.Network.Monitor.General channel/state:1/stream
//   sub:   f4 Inform notifyMediaVK, then bc frames carrying CPAV (DHAV) packets
//   main:  Monitor.General state:0, then logout and close.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node live_probe.mjs [host] [channel0] [stream] [seconds]
// Credentials come only from env vars and are never printed or written.
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { splitTransportFrames, createAvDemuxer } from "./cpav.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const proto = await import(pathToFileURL(path.join(HERE, "..", "nvr-viewer", "src", "cpplus", "protocol.js")).href);
const [host = "192.168.1.5", chArg = "0", streamArg = "0", secArg = "10"] = process.argv.slice(2);
const PORT = 25001;
const CHANNEL = Number(chArg);
const STREAM = Number(streamArg);
const SECONDS = Number(secArg);
const OUT = path.join(HERE, "scratch-video");
const KEEPALIVE_MS = 10_000;
const STEP_TIMEOUT_MS = 8_000;

const user = process.env.CPPLUS_USER;
const pass = process.env.CPPLUS_PASS;
if (!user || !pass) { process.stderr.write("set CPPLUS_USER and CPPLUS_PASS\n"); process.exit(2); }
const say = (s) => process.stdout.write(`[${new Date().toISOString()}] ${s}\n`);

// ---------- f4 text frames ----------
function f4Frame(fields) {
  const body = Buffer.from(Object.entries(fields).map(([k, v]) => `${k}:${v}\r\n`).join("") + "\r\n", "latin1");
  const h = Buffer.alloc(32); h[0] = 0xf4; h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}
const parseF4 = (payload) => Object.fromEntries(payload.toString("latin1").split(/\r?\n/).filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]));

// ---------- a framed reader with "wait for next frame matching" ----------
function framedReader(stream, onOther) {
  let rx = Buffer.alloc(0);
  const waiters = [];
  stream.on("data", (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    const { frames, rest } = proto.readFrames(rx);
    rx = Buffer.from(rest);
    for (const f of frames) {
      const i = waiters.findIndex((w) => w.match(f));
      if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(f); } else onOther?.(f);
    }
  });
  return (match, what) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), STEP_TIMEOUT_MS);
    waiters.push({ match, resolve, timer });
  });
}
const isF4 = (method) => (f) => f.header[0] === 0xf4 && parseF4(f.payload).Method === method;
const nextAny = () => true;

// ---------- main session ----------
async function openMain() {
  const sock = net.connect(PORT, host);
  await new Promise((res, rej) => { sock.once("connect", res); sock.once("error", rej); });
  sock.write(proto.PREAMBLE);
  let pre = Buffer.alloc(0);
  await new Promise((res) => { const on = (d) => { pre = Buffer.concat([pre, d]); if (proto.preTlsConsumed(pre)) { sock.removeListener("data", on); res(); } }; sock.on("data", on); });
  sock.pause();
  const t = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  await new Promise((res, rej) => { t.once("secureConnect", res); t.once("error", rej); });
  return t;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const t = await openMain();
  say("main: TLS up");
  const wait = framedReader(t, (f) => { if (f.header[0] !== 0xb1) say(`main: unsolicited cmd=0x${f.header[0].toString(16)} ${f.payload.subarray(0, 120).toString("latin1").replace(/\s+/g, " ")}`); });

  t.write(proto.realmRequest());
  const realmF = await wait(nextAny, "realm");
  const realm = proto.parseRealm(realmF.payload);
  if (!realm) throw new Error("no realm in reply");
  t.write(proto.loginRequest(user, proto.loginHash(user, pass, realm.realm, realm.random)));
  const loginF = await wait(nextAny, "login reply");
  const triesLeft = loginF.header[30];
  if (!proto.isLoginOk(loginF.header)) {
    say(`LOGIN FAILED: code=${loginF.header.subarray(8, 10).toString("hex")} triesLeft=${triesLeft}. Not retrying.`);
    t.destroy(); process.exit(1);
  }
  const session = proto.sessionFromLogin(loginF.header);
  say(`login OK, session=${session}, triesLeft byte=${triesLeft}, reply text: ${loginF.payload.toString("latin1").replace(/\s+/g, " ")}`);
  const keep = setInterval(() => { const h = Buffer.alloc(32); h[0] = 0xa1; t.write(h); }, KEEPALIVE_MS);

  let txId = 100;
  const ask = async (fields, method) => {
    t.write(f4Frame({ TransactionID: ++txId, ...fields }));
    const r = await wait(isF4(`${method}Response`), method);
    return parseF4(r.payload);
  };

  let sub = null;
  let rawSub = null;
  try {
    const add = await ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObject");
    say(`AddObject -> ${JSON.stringify(add)}`);
    const connId = add.ConnectionID;
    if (add.FaultCode !== "OK" || !connId) throw new Error("AddObject refused");

    sub = net.connect(PORT, host);
    await new Promise((res, rej) => { sub.once("connect", res); sub.once("error", rej); });
    rawSub = fs.createWriteStream(path.join(OUT, `live-ch${CHANNEL}-s${STREAM}.bin`));
    let subBuf = Buffer.alloc(0);
    let subBytes = 0;
    const subTexts = [];
    let ackResolve;
    const acked = new Promise((r) => { ackResolve = r; });
    sub.on("data", (d) => {
      rawSub.write(d); subBytes += d.length;
      subBuf = Buffer.concat([subBuf, d]);
      const { frames, rest } = splitTransportFrames(subBuf);
      subBuf = Buffer.from(rest);
      for (const f of frames) if (f.cmd === 0xf4) { const m = parseF4(f.payload); subTexts.push(m); if (m.Method === "GetParameterNamesResponse") ackResolve(m); }
    });
    sub.write(f4Frame({ TransactionID: 0, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: session, ConnectionID: connId, Encrypt: 0 }));
    const ack = await Promise.race([acked, new Promise((_, rej) => setTimeout(() => rej(new Error("no AckSubChannel reply")), STEP_TIMEOUT_MS))]);
    say(`sub: AckSubChannel -> FaultCode=${ack.FaultCode}`);
    const subKeep = setInterval(() => { const h = Buffer.alloc(32); h[0] = 0xa1; sub.write(h); }, KEEPALIVE_MS);

    const start = await ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: CHANNEL, state: 1, ConnectionID: connId, stream: STREAM, specifictype: 0 }, "GetParameterNames");
    say(`Monitor.General start (no cipher/salt) -> ${JSON.stringify(start)}`);

    await new Promise((r) => setTimeout(r, SECONDS * 1000));
    say(`sub: received ${subBytes} bytes in ${SECONDS}s; sub text frames: ${subTexts.map((m) => `${m.Method}/${m.ParameterName}/Encrypt=${m.Encrypt ?? "-"}`).join(", ")}`);

    const stop = await ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: CHANNEL, state: 0, ConnectionID: connId, stream: STREAM, specifictype: 0 }, "GetParameterNames");
    say(`Monitor.General stop -> FaultCode=${stop.FaultCode}`);
    clearInterval(subKeep);
  } finally {
    sub?.destroy();
    await new Promise((r) => (rawSub ? rawSub.end(r) : r()));
    try {
      const id = 9000;
      t.write(proto.rpcFrame(id, session, { method: "global.logout", params: null }));
      await wait((f) => f.header[0] === 0xf6 && f.payload.toString("latin1").includes(`"id":${id}`), "logout").catch(() => {});
      say("logout sent");
    } finally { clearInterval(keep); t.end(); t.destroy(); }
  }
  summarize();
}

function summarize() {
  const file = path.join(OUT, `live-ch${CHANNEL}-s${STREAM}.bin`);
  const { frames } = splitTransportFrames(fs.readFileSync(file));
  const demux = createAvDemuxer();
  const pkts = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => demux.push(f.payload));
  const video = pkts.filter((p) => p.type === 0xfd || p.type === 0xfc);
  const firstI = video.findIndex((p) => p.type === 0xfd);
  say(`media: ${frames.length} transport frames, ${pkts.length} AV packets (${pkts[0]?.magic}), ${video.length} video, first I at #${firstI}, ext=${JSON.stringify(video[firstI]?.ext)}`);
  if (firstI >= 0) {
    const es = path.join(OUT, `live-ch${CHANNEL}-s${STREAM}.h265`);
    fs.writeFileSync(es, Buffer.concat(video.slice(firstI).map((p) => p.data)));
    say(`wrote elementary stream ${es}`);
  }
}

main().catch((e) => { say(`ERROR: ${e.message}`); process.exit(1); });
