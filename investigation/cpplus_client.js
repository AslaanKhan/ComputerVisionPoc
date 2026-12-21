// Pure-Node CP Plus/Dahua client: preamble + TLS + binary login + JSON-RPC.
// No SDK, no CP Plus software. Derived entirely from our own capture of our own NVR.
const net = require("node:net");
const tls = require("node:tls");
const crypto = require("node:crypto");

const HOST = process.argv[2] || "192.168.1.5";
const PORT = Number(process.argv[3] || 25001);
const USER = process.argv[4] || "admin";
const PASS = process.argv[5] || "";
const PREAMBLE = Buffer.from("ae07006000000000000000000000000000000000000000000402000100002b00", "hex");
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(3)}s]`, ...a);

const md5u = (s) => crypto.createHash("md5").update(Buffer.from(s, "latin1")).digest("hex").toUpperCase();
function gen1(pwd) {
  const d = crypto.createHash("md5").update(Buffer.from(pwd, "latin1")).digest();
  const C = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  let o = ""; for (let i = 0; i < 16; i += 2) o += C[(d[i] + d[i + 1]) % 62]; return o;
}
function loginHash(user, pass, realm, random) {
  const gen2 = md5u(`${user}:${realm}:${pass}`);
  const H1 = md5u(`${user}:${random}:${gen2}`);
  const H2 = md5u(`${user}:${random}:${gen1(pass)}`);
  return H1 + H2;
}
// binary ae05 frame: [ae 05 00 60][len LE][16 zero][05 02 00 <sub>][00 00 2b 00][body]
function binFrame(sub, body) {
  const b = body || Buffer.alloc(0);
  const h = Buffer.alloc(32);
  Buffer.from([0xae, 0x05, 0x00, 0x60]).copy(h, 0);
  h.writeUInt32LE(b.length, 4);
  Buffer.from([0x05, 0x02, 0x00, sub, 0x00, 0x00, 0x2b, 0x00]).copy(h, 24);
  return Buffer.concat([h, b]);
}
let rpcId = 1;
function rpcFrame(obj, session) {
  const o = Object.assign({ id: rpcId }, obj, { session });
  const json = Buffer.from(JSON.stringify(o), "latin1");
  const h = Buffer.alloc(32);
  h[0] = 0xf6;
  h.writeUInt32LE(json.length, 4);
  h.writeUInt32LE(rpcId, 8);
  h.writeUInt32LE(json.length, 16);
  h.writeUInt32LE(session >>> 0, 24);
  rpcId++;
  return Buffer.concat([h, json]);
}

// --- framed reader over the TLS socket: yields {header, cmd, len, payload} ---
function makeReader(sock, onFrame) {
  let buf = Buffer.alloc(0);
  sock.on("data", (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 32) {
      const len = buf.readUInt32LE(4);
      if (buf.length < 32 + len) break;
      const header = buf.slice(0, 32), payload = buf.slice(32, 32 + len);
      buf = buf.slice(32 + len);
      onFrame(header, payload);
    }
  });
}

const sock = net.connect(PORT, HOST);
sock.setTimeout(15000);
sock.on("timeout", () => { log("FAIL: tcp idle"); process.exit(2); });
sock.on("error", (e) => { log("sock err", e.message); process.exit(2); });
let pre = Buffer.alloc(0);
sock.once("connect", () => { log(`TCP ${HOST}:${PORT}; preamble`); sock.write(PREAMBLE); });
sock.on("data", onPre);
function onPre(ch) {
  pre = Buffer.concat([pre, ch]);
  let off = 0;
  if (pre.length >= 6 && pre.slice(0, 6).every((b) => b === 0)) off += 6;
  if (pre.length >= off + 32) off += 32; else return;
  sock.removeListener("data", onPre); sock.pause();
  const t = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" }, () => run(t));
  t.setTimeout(15000);
  t.on("timeout", () => { log("FAIL: tls idle"); process.exit(2); });
  t.on("error", (e) => { log("tls err", e.message); process.exit(2); });
}

async function run(t) {
  log(`TLS up (${t.getProtocol()})`);
  let stage = "realm", session = 0;
  const pending = new Map();
  let onLogin;
  const loggedIn = new Promise((r) => (onLogin = r));

  makeReader(t, (header, payload) => {
    if (stage === "realm") {
      const txt = payload.toString("latin1");
      const realm = (txt.match(/Realm:([^\r\n]+)/) || [])[1];
      const random = (txt.match(/Random:([^\r\n]+)/) || [])[1];
      log(`realm=${JSON.stringify(realm)} random=${JSON.stringify(random)}`);
      stage = "login";
      t.write(binFrame(0x08, Buffer.from(`${USER}&&${loginHash(USER, PASS, realm, random)}`, "latin1")));
    } else if (stage === "login") {
      const ok = header[8] === 0x00 && header[9] === 0x08;
      session = header.readUInt32LE(16);
      log(`login -> ${ok ? "SUCCESS" : "FAIL"}; session=${session}`);
      if (!ok) process.exit(1);
      stage = "rpc";
      onLogin();
    } else {
      const s = payload.toString("latin1").trim();
      if (!s.startsWith("{")) return;
      let o; try { o = JSON.parse(s); } catch { return; }
      const p = pending.get(o.id);
      if (p) { pending.delete(o.id); p(o); }
    }
  });
  t.write(binFrame(0x01, null));              // realm request
  await loggedIn;

  const call = (method, extra = {}) => new Promise((resolve) => {
    const id = rpcId;
    pending.set(id, resolve);
    t.write(rpcFrame(Object.assign({ method, params: null }, extra), session));
  });

  const hw = await call("magicBox.getHardwareVersion");
  log(`hardware: ${JSON.stringify(hw.params)}`);
  const chans = await call("LogicDeviceManager.getVideoChannelsInfo", { params: { type: "Input" } });
  log(`getVideoChannelsInfo RAW: ${JSON.stringify(chans).slice(0, 1800)}`);
  const st = await call("LogicDeviceManager.getCameraState", { params: { uniqueChannels: [0, 1, 2, 3] } });
  log(`getCameraState RAW: ${JSON.stringify(st).slice(0, 1200)}`);
  const rc = await call("configManager.getConfig", { params: { name: "RemoteChannel" } });
  log(`RemoteChannel RAW: ${JSON.stringify(rc).slice(0, 1200)}`);

  log("done");
  try { t.end(); } catch {}
  process.exit(0);
}
