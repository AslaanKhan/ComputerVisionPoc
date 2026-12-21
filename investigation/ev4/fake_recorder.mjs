// E-V4 fake recorder: plays an auto-registering Dahua-family device against the licensed Dahua
// NetSDK running as the platform (ListenServer on 127.0.0.1 only). It never talks to the real
// recorder: replies come from our own earlier KVMS capture of our own NVR (decrypted .bin files).
// Logs every frame both ways. Credentials are never involved: the SDK logs in with dummy values
// and this fake accepts any hash (masked in logs anyway).
//
// Usage: node fake_recorder.mjs [sdkPort=17000] [mode=observe|dialback]
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitFrames, describeFrame, maskText } from "../mitm/frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAP = path.join(HERE, "..", "mitm", "captures", "2026-12-21T06-37-49-345Z");
const REG_FRAME = fs.readFileSync(path.join(HERE, "..", "scratch-video", "ac-conn1.bin")); // b4 type 7 "NVR001"
const SDK_HOST = "127.0.0.1";
const SDK_PORT = Number(process.argv[2] || 17000);
const MODE = process.argv[3] || "observe";
const FAKE_SESSION = 0x0abc1234;
const LOG = path.join(HERE, `fake-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);

const logStream = fs.createWriteStream(LOG);
const say = (s) => { const line = `[${new Date().toISOString()}] ${s}`; process.stdout.write(line + "\n"); logStream.write(line + "\n"); };

// ---- reply table from our own capture (n2c = what the real NVR answered KVMS) ----
const frames = (f) => splitFrames(fs.readFileSync(path.join(CAP, f))).frames;
const c2n = frames("conn2-c2n.bin");
const n2c = frames("conn2-n2c.bin");
const jsonOf = (fr) => { try { return JSON.parse(fr.subarray(32).toString("latin1").replace(/\0+$/, "")); } catch { return null; } };
const rpcReplyById = new Map(n2c.filter((f) => f[0] === 0xf6).map((f) => [jsonOf(f)?.id, f]));
const rpcReplyByMethod = new Map();
for (const f of c2n.filter((x) => x[0] === 0xf6)) {
  const j = jsonOf(f);
  if (j && rpcReplyById.has(j.id) && !rpcReplyByMethod.has(j.method)) rpcReplyByMethod.set(j.method, rpcReplyById.get(j.id));
}
const b4ByType = new Map();
for (const f of n2c.filter((x) => x[0] === 0xb4)) if (!b4ByType.has(f[8])) b4ByType.set(f[8], f);
const firstOf = (cmd) => n2c.find((x) => x[0] === cmd);
const loginReplyTemplate = n2c.filter((x) => x[0] === 0xbe)[1]; // "Function:..MediaEncrypt:2.." success reply
say(`reply table: ${rpcReplyByMethod.size} rpc methods, b4 types [${[...b4ByType.keys()]}], login template ${loginReplyTemplate?.length}B`);

// ---- helpers ----
const hdr = (cmd, len = 0) => { const h = Buffer.alloc(32); h[0] = cmd; h.writeUInt32LE(len, 4); return h; };
const withCmd = (frame, cmd) => { const f = Buffer.from(frame); f[0] = cmd; return f; };
const f4Text = (fields) => Object.entries(fields).map(([k, v]) => `${k}:${v}\r\n`).join("") + "\r\n";
const f4Frame = (fields) => { const body = Buffer.from(f4Text(fields), "latin1"); const h = hdr(0xf4, body.length); h[2] = 0x00; h[3] = 0x78; return Buffer.concat([h, body]); };
const parseF4 = (payload) => Object.fromEntries(payload.toString("latin1").split(/\r?\n/).filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]));

function logFrame(tag, frame) {
  const d = describeFrame(frame);
  say(`${tag} cmd=0x${d.cmd} len=${d.payloadLen}\n    hdr: ${d.headerHex}${d.text ? `\n    txt: ${JSON.stringify(d.text)}` : ""}${d.hex64 ? `\n    hex64: ${d.hex64}` : ""}${d.media ? `\n    media: ${d.media}` : ""}`);
}

// ---- one TCP connection to the SDK, framed, with per-connection handler ----
let nextConnectionId = 777001;
const pendingSub = []; // sub-link requests the SDK made on the main connection

function openConn(name, onFrame, firstBytes) {
  const sock = net.connect(SDK_PORT, SDK_HOST);
  let rx = Buffer.alloc(0);
  const send = (buf, why = "") => { logFrame(`${name} >>SDK ${why}`, buf); sock.write(buf); };
  sock.on("connect", () => { say(`${name}: connected to ${SDK_HOST}:${SDK_PORT} (local ${sock.localPort})`); if (firstBytes) send(firstBytes, "(first)"); });
  sock.on("data", (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    const { frames: fs2, rest, broken } = splitFrames(rx);
    if (broken) { say(`${name}: UNFRAMED bytes from SDK: ${rx.subarray(0, 64).toString("hex")}`); rx = Buffer.alloc(0); return; }
    rx = Buffer.from(rest);
    for (const f of fs2) { logFrame(`${name} <<SDK`, f); onFrame(f, send, sock); }
  });
  sock.on("close", () => say(`${name}: closed`));
  sock.on("error", (e) => say(`${name}: error ${e.message}`));
  return sock;
}

// ---- main (registration) connection behaviour ----
function mainHandler(f, send) {
  const cmd = f[0];
  if (cmd === 0xa0 || cmd === 0xae) {
    const step = f[27];
    if (step === 0x01 || f.length === 32 && step !== 0x08) {
      const body = Buffer.from("Realm:Login to fakefakefakefakefakefakefakefake\r\nRandom:123456789\r\n\r\n", "latin1");
      const h = hdr(0xb0, body.length); h[2] = 0x00; h[3] = 0x78; h[8] = 0x01; h[9] = 0x0e; h[10] = 0x04;
      return send(Buffer.concat([h, body]), "(realm reply)");
    }
    const r = withCmd(loginReplyTemplate, 0xb0);
    r.writeUInt32LE(FAKE_SESSION, 16);
    return send(r, "(login OK reply, from captured template)");
  }
  if (cmd === 0xa1) return send(withCmd(hdr(0xb1), 0xb1), "(keepalive)");
  if (cmd === 0xa4) {
    const r = b4ByType.get(f[8]);
    if (r) return send(r, `(b4 type ${f[8]} from capture)`);
    return say(`  no captured b4 for a4 type ${f[8]} -> no reply`);
  }
  if (cmd === 0x23) return send(firstOf(0xe3), "(e3 from capture)");
  if (cmd === 0x68) { const r = Buffer.from(firstOf(0x69)); f.copy(r, 8, 8, 16); return send(r, "(69 from capture)"); }
  if (cmd === 0xf6) {
    const j = jsonOf(f);
    if (!j) return say("  f6 unparsable");
    const tmpl = rpcReplyByMethod.get(j.method);
    let replyObj;
    if (tmpl) { replyObj = jsonOf(tmpl); replyObj.id = j.id; replyObj.session = FAKE_SESSION; }
    else replyObj = { id: j.id, result: false, error: { code: 268894209, message: "fake: not in capture" }, session: FAKE_SESSION };
    const body = Buffer.from(JSON.stringify(replyObj) + "\n", "latin1");
    const h = hdr(0xf6, body.length); h.writeUInt32LE(j.id >>> 0, 8); h.writeUInt32LE(body.length, 16); h.writeUInt32LE(FAKE_SESSION, 24);
    return send(Buffer.concat([h, body]), tmpl ? "(rpc from capture)" : "(rpc fake error)");
  }
  if (cmd === 0xf4) {
    const req = parseF4(f.subarray(32));
    say(`  F4 REQUEST fields: ${maskText(JSON.stringify(req))}`);
    if (/ControlConnection/.test(req.ParameterName || "")) {
      const id = nextConnectionId++;
      pendingSub.push({ id, req });
      const reply = { TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: req.ParameterName, FaultCode: "OK", IP: "0.0.0.0", Port: 0, ConnectionID: id };
      send(f4Frame(reply), "(f4 ControlConnection reply, captured format)");
      if (MODE === "dialback") setTimeout(() => dialBack(id, req), 200);
      return;
    }
    if (/RegSubLink/.test(req.ParameterName || "")) {
      const id = nextConnectionId++;
      const token = process.env.FAKE_TOKEN ?? "FAKETOKEN0001";
      pendingSub.push({ id, req, token });
      const reply = { TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: req.ParameterName, FaultCode: "OK" };
      if (process.env.REPLY_ADDR !== "0") { reply.IP = "0.0.0.0"; reply.Port = 0; }
      if (process.env.REPLY_CONNID !== "0") reply.ConnectionID = id;
      if (process.env.REPLY_TOKEN !== "0") reply.Token = token;
      for (const kv of (process.env.REPLY_EXTRA || "").split(";").filter(Boolean)) { const [k, v] = kv.split("="); reply[k] = v.replace("$ID", id); }
      send(f4Frame(reply), "(f4 RegSubLink reply, TRIAL format)");
      if (MODE === "dialback") setTimeout(() => dialBack(id, req, token), Number(process.env.DIAL_DELAY || 200));
      return;
    }
    if (/Monitor\.General/.test(req.ParameterName || "")) { send(f4Frame({ ...pick(req, ["TransactionID", "ParameterName", "ConnectionID"]), Method: `${req.Method}Response`, FaultCode: "OK" }), "(monitor OK)"); return startMedia(req); }
    return say("  f4 not handled -> no reply");
  }
  if (cmd === 0x0a) return send(hdr(0x0b), "(logout ack)");
  say(`  unhandled cmd 0x${cmd.toString(16)} -> no reply`);
}
const pick = (o, ks) => Object.fromEntries(ks.filter((k) => k in o).map((k) => [k, o[k]]));

// ---- dial-back: act like the recorder opening a sub-link to the platform ----
function dialBack(connectionId, req, token) {
  const kind = process.env.DIAL_KIND || "ack";
  say(`DIALBACK kind=${kind} for ConnectID ${connectionId}`);
  const base = { TransactionID: 0 };
  let first;
  if (kind === "ack") first = f4Frame({ ...base, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: FAKE_SESSION, ConnectionID: connectionId, Encrypt: 0 });
  else if (kind === "ack-connectid") first = f4Frame({ ...base, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: FAKE_SESSION, ConnectID: connectionId, Encrypt: 0 });
  else if (kind === "regsublink") first = f4Frame({ ...base, Method: "AddObject", ParameterName: "Dahua.Device.Network.RegSubLink", SessionID: FAKE_SESSION, ConnectID: connectionId, Token: token });
  else if (kind === "reg") first = REG_FRAME;
  else if (kind === "regid") { first = Buffer.from(REG_FRAME); const off = Number(process.env.ID_OFF || 12); first.writeUInt32LE(connectionId, off); if (process.env.CHN_OFF) first.writeUInt32LE(Number(process.env.CHN || 0), Number(process.env.CHN_OFF)); }
  else if (kind === "silent") first = null;
  else if (kind === "custom") first = f4Frame(Object.fromEntries((process.env.DIAL_FIELDS || "").split(";").filter(Boolean).map((kv) => { const [k, v] = kv.split("="); return [k, v.replace("$ID", connectionId).replace("$SESSION", FAKE_SESSION).replace("$TOKEN", token)]; })));
  const sock = openConn(`sub${connectionId}`, (f, send) => {
    if (f[0] === 0xa1) return send(hdr(0xb1), "(keepalive)");
    if (f[0] === 0xf4) {
      const q = parseF4(f.subarray(32));
      if (/AckSubChannel/.test(q.ParameterName || "")) {
        return send(f4Frame({ TransactionID: q.TransactionID, Method: `${q.Method}Response`, ParameterName: q.ParameterName, SessionID: q.SessionID, ConnectionID: q.ConnectionID, FaultCode: "OK" }), "(AckSubChannel response, captured format)");
      }
    }
  }, first);
  subSockets.set(connectionId, sock);
}

// ---- media: replay captured CPAV/DHAV bc frames on the sub-link that the SDK bound ----
const subSockets = new Map();
const readHead = (file, n) => { const fd = fs.openSync(file, "r"); const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd); return b.subarray(0, got); };
function startMedia(req) {
  const id = Number(req.ConnectionID || req.ConnectID);
  const sock = subSockets.get(id) || [...subSockets.values()].pop();
  if (!sock) return say(`  no sub-link socket for ${id}; cannot send media`);
  const media = splitFrames(readHead(path.join(CAP, "conn7-n2c.bin"), 4_000_000)).frames.filter((f) => f[0] === 0xbc).slice(0, 400);
  say(`  MEDIA: sending ${media.length} captured bc frames on sub-link ${id}`);
  let i = 0;
  const t = setInterval(() => { if (i >= media.length || sock.destroyed) { clearInterval(t); say(`  MEDIA: sent ${i} frames`); return; } sock.write(media[i++]); }, 20);
}

// ---- go ----
say(`fake recorder -> SDK ${SDK_HOST}:${SDK_PORT}, mode=${MODE}, log ${LOG}`);
openConn("main", mainHandler, REG_FRAME);
setTimeout(() => { say("time limit reached; exiting"); process.exit(0); }, Number(process.env.FAKE_SECONDS || 60) * 1000);
