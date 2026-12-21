// E-V6 fake recorder: the E-V4 fake (ev4/fake_recorder.mjs) extended so it can follow the stock
// Dahua NetSDK into TLS. Loopback only (127.0.0.1:<sdkPort>, never 7000), never the real recorder.
// Replies come from our own earlier KVMS capture of our own NVR, as in E-V4.
//
// What is new: every connection watches the raw bytes the SDK sends. If they start with a TLS
// record (0x16 0x03) the fake becomes the TLS SERVER on that socket (throwaway loopback cert in
// ./testcert), then keeps speaking the same frames inside TLS. Optional env:
//   SUB_TLS_CLIENT=1   on the sub-link, after our b4, start TLS as the CLIENT if the SDK stays silent
//   SUB_SILENT_MS=1500 how long to wait for the SDK on the sub-link before that
// Usage: node fake_recorder6.mjs [sdkPort=17000] [mode=dialback]
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { splitFrames, describeFrame, maskText } from "../mitm/frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CAP = path.join(HERE, "..", "mitm", "captures", "2026-12-21T06-37-49-345Z");
const REG_FRAME = fs.readFileSync(path.join(HERE, "..", "scratch-video", "ac-conn1.bin"));
const SDK_HOST = "127.0.0.1";
const SDK_PORT = Number(process.argv[2] || 17000);
const MODE = process.argv[3] || "dialback";
if (SDK_PORT === 7000) throw new Error("isolation rule: never 7000");
const FAKE_SESSION = 0x0abc1234;
const TLS_CTX = tls.createSecureContext({
  key: fs.readFileSync(path.join(HERE, "testcert", "fake-key.pem")),
  cert: fs.readFileSync(path.join(HERE, "testcert", "fake-cert.pem")),
});

const say = (s) => process.stdout.write(`[${new Date().toISOString()}] ${s}\n`);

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
const loginReplyTemplate = n2c.filter((x) => x[0] === 0xbe)[1];

const hdr = (cmd, len = 0) => { const h = Buffer.alloc(32); h[0] = cmd; h.writeUInt32LE(len, 4); return h; };
const withCmd = (frame, cmd) => { const f = Buffer.from(frame); f[0] = cmd; return f; };
const f4Text = (fields) => Object.entries(fields).map(([k, v]) => `${k}:${v}\r\n`).join("") + "\r\n";
const f4Frame = (fields) => { const body = Buffer.from(f4Text(fields), "latin1"); const h = hdr(0xf4, body.length); h[3] = 0x78; return Buffer.concat([h, body]); };
const parseF4 = (p) => Object.fromEntries(p.toString("latin1").split(/\r?\n/).filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]));
const pick = (o, ks) => Object.fromEntries(ks.filter((k) => k in o).map((k) => [k, o[k]]));

function logFrame(tag, frame) {
  const d = describeFrame(frame);
  const txt = d.text ? `\n    txt: ${maskText(JSON.stringify(d.text)).replace(/salt:[0-9A-F]{16,}/g, "salt:<hex " + "masked>")}` : "";
  say(`${tag} cmd=0x${d.cmd} len=${d.payloadLen}\n    hdr: ${d.headerHex}${txt}${d.hex64 && !d.text ? `\n    hex64: ${d.hex64}` : ""}`);
}

// One connection to the SDK. Starts plaintext; upgrades to TLS server on a ClientHello, or to TLS
// client on request. `layer` tells which transport each frame used.
function openConn(name, onFrame, firstBytes, opts = {}) {
  const raw = net.connect(SDK_PORT, SDK_HOST);
  const c = { name, raw, io: raw, layer: "plain", rx: Buffer.alloc(0), gotAny: false };
  c.send = (buf, why = "") => { logFrame(`${name} [${c.layer}] >>SDK ${why}`, buf); c.io.write(buf); };

  const onPlain = (chunk) => {
    if (!c.gotAny) say(`${name}: first bytes from SDK (${chunk.length} B): ${chunk.subarray(0, 64).toString("hex")}`);
    if (c.rx.length === 0 && chunk[0] === 0x16 && chunk[1] === 0x03) {
      say(`${name}: SDK sent a TLS record (ClientHello ${chunk.length} B, record ver ${chunk.subarray(1, 3).toString("hex")}, hello ver ${chunk.subarray(9, 11).toString("hex")}, head ${chunk.subarray(0, 16).toString("hex")}) -> fake becomes TLS SERVER`);
      raw.removeListener("data", onPlain);
      raw.pause();
      raw.unshift(chunk);
      return upgrade(true);
    }
    c.gotAny = true;
    consume(chunk);
  };
  const consume = (chunk) => {
    c.rx = Buffer.concat([c.rx, chunk]);
    const { frames: fs2, rest, broken } = splitFrames(c.rx);
    if (broken) { say(`${name} [${c.layer}]: UNFRAMED bytes from SDK: ${c.rx.subarray(0, 64).toString("hex")}`); c.rx = Buffer.alloc(0); return; }
    c.rx = Buffer.from(rest);
    for (const f of fs2) { logFrame(`${name} [${c.layer}] <<SDK`, f); onFrame(f, c.send, c); }
  };
  const upgrade = (asServer) => {
    const t = asServer
      ? new tls.TLSSocket(raw, { isServer: true, secureContext: TLS_CTX })
      : tls.connect({ socket: raw, rejectUnauthorized: false });
    c.io = t; c.layer = "tls-handshaking"; c.rx = Buffer.alloc(0);
    t.on(asServer ? "secure" : "secureConnect", () => { c.layer = "tls"; say(`${name}: TLS up (${asServer ? "fake=server" : "fake=client"}) ${t.getProtocol()} ${t.getCipher()?.name}`); });
    t.on("data", (d) => { c.gotAny = true; consume(d); });
    t.on("error", (e) => say(`${name}: TLS error ${e.code || ""} ${e.message}`));
    t.on("close", () => say(`${name}: TLS closed`));
  };
  c.startTlsClient = () => { say(`${name}: fake starts TLS as CLIENT`); raw.removeListener("data", onPlain); upgrade(false); };
  raw.on("connect", () => { say(`${name}: connected (local ${raw.localPort})`); if (firstBytes) c.send(firstBytes, "(first)"); opts.onConnect?.(c); });
  raw.on("data", onPlain);
  raw.on("close", () => say(`${name}: closed (wire in ${raw.bytesRead} B, out ${raw.bytesWritten} B)`));
  raw.on("error", (e) => say(`${name}: error ${e.message}`));
  return c;
}

let nextConnectionId = 777001;
function mainHandler(f, send, conn) {
  const cmd = f[0];
  if (cmd === 0xa0 || cmd === 0xae) {
    const step = f[27];
    // A TLS-announcing preamble (byte 1 = 0x07, as CP Plus clients send `ae 07 00 60`): answer with
    // the real recorder's pre-TLS reply, captured in E-V5 (be 00 00 78 00000000 01 0f ...).
    if (conn.layer === "plain" && f[1] === 0x07 && f.length === 32) { const r = hdr(Number(process.env.PRE_REPLY_CMD || 0xbe)); r[3] = 0x78; r[8] = 0x01; r[9] = 0x0f; return send(r, "(pre-TLS reply, real recorder bytes; cmd from PRE_REPLY_CMD)"); }
    if (step === 0x01 || (f.length === 32 && step !== 0x08)) {
      const body = Buffer.from("Realm:Login to fakefakefakefakefakefakefakefake\r\nRandom:123456789\r\n\r\n", "latin1");
      const h = hdr(0xb0, body.length); h[3] = 0x78; h[8] = 0x01; h[9] = 0x0e; h[10] = 0x04;
      return send(Buffer.concat([h, body]), "(realm reply)");
    }
    const r = withCmd(loginReplyTemplate, 0xb0);
    r.writeUInt32LE(FAKE_SESSION, 16);
    return send(r, "(login OK reply, captured template)");
  }
  if (cmd === 0xa1) return send(hdr(0xb1), "(keepalive)");
  if (cmd === 0xa4) { const r = b4ByType.get(f[8]); return r ? send(r, `(b4 type ${f[8]})`) : say(`  no b4 for type ${f[8]}`); }
  if (cmd === 0x23) return send(firstOf(0xe3), "(e3)");
  if (cmd === 0x68) { const r = Buffer.from(firstOf(0x69)); f.copy(r, 8, 8, 16); return send(r, "(69)"); }
  if (cmd === 0xf6) {
    const j = jsonOf(f);
    if (!j) return say("  f6 unparsable");
    const tmpl = rpcReplyByMethod.get(j.method);
    let o;
    if (tmpl) { o = jsonOf(tmpl); o.id = j.id; o.session = FAKE_SESSION; } else o = { id: j.id, result: false, error: { code: 268894209, message: "fake: not in capture" }, session: FAKE_SESSION };
    const body = Buffer.from(JSON.stringify(o) + "\n", "latin1");
    const h = hdr(0xf6, body.length); h.writeUInt32LE(j.id >>> 0, 8); h.writeUInt32LE(body.length, 16); h.writeUInt32LE(FAKE_SESSION, 24);
    return send(Buffer.concat([h, body]), tmpl ? "(rpc)" : "(rpc fake error)");
  }
  if (cmd === 0xf4) {
    const req = parseF4(f.subarray(32));
    if (/RegSubLink/.test(req.ParameterName || "")) {
      const id = nextConnectionId++;
      // E-V5 showed the real recorder's reply format; reproduce it.
      send(f4Frame({ TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: req.ParameterName, FaultCode: "OK", IP: "0.0.0.0", Port: 0, ConnectID: id, Use: req.Use }), "(RegSubLink reply, E-V5 real format)");
      if (MODE === "dialback") setTimeout(() => dialBack(id), 120);
      return;
    }
    if (/Monitor\.General/.test(req.ParameterName || "")) {
      send(f4Frame({ ...pick(req, ["TransactionID", "ParameterName", "ConnectionID"]), Method: `${req.Method}Response`, FaultCode: "OK" }), "(monitor OK)");
      if (req.state === "1") startMedia(req);
      return;
    }
    if (/ControlConnection\.Passive/.test(req.ParameterName || "") && req.Method === "DeleteObject") {
      return send(f4Frame({ TransactionID: req.TransactionID, Method: "DeleteObjectResponse", ParameterName: req.ParameterName, FaultCode: "OK" }), "(delete OK)");
    }
    return say("  f4 not handled -> no reply");
  }
  if (cmd === 0x0a) return send(hdr(0x0b), "(logout ack)");
  say(`  unhandled cmd 0x${cmd.toString(16)} -> no reply`);
}

// The recorder's dial-back, exactly as the real CP Plus did it in E-V5: plaintext b4 with the
// ConnectID at bytes 24..27 and the channel at byte 28.
const subs = new Map();
function dialBack(id) {
  const first = Buffer.from(REG_FRAME);
  first.writeUInt32LE(id, 24);
  first[28] = 1;
  first[17] = 0;
  say(`DIALBACK ConnectID ${id}`);
  const c = openConn(`sub${id}`, (f, send) => {
    if (f[0] === 0xa1) return send(hdr(0xb1), "(keepalive)");
    if (f[0] === 0xf4) {
      const q = parseF4(f.subarray(32));
      say(`  sub F4 fields: ${JSON.stringify(q)}`);
      if (/AckSubChannel/.test(q.ParameterName || "")) {
        const reply = () => send(f4Frame({ TransactionID: q.TransactionID, Method: `${q.Method}Response`, ParameterName: q.ParameterName, SessionID: q.SessionID, ConnectionID: q.ConnectionID, FaultCode: "OK" }), "(AckSubChannel OK)");
        // ACK_DELAY_MS: hold the reply to see whether the SDK starts TLS before or after it.
        const delay = Number(process.env.ACK_DELAY_MS || 0);
        if (delay) { say(`  holding AckSubChannel reply for ${delay} ms`); return setTimeout(reply, delay); }
        return reply();
      }
    }
    say(`  sub: unhandled 0x${f[0].toString(16)}`);
  }, first, {
    onConnect: (cc) => {
      if (process.env.SUB_TLS_CLIENT === "1") setTimeout(() => { if (!cc.gotAny && cc.layer === "plain") cc.startTlsClient(); }, Number(process.env.SUB_SILENT_MS || 1500));
    },
  });
  subs.set(id, c);
}

const readHead = (file, n) => { const fd = fs.openSync(file, "r"); const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd); return b.subarray(0, got); };
function startMedia(req) {
  const id = Number(req.ConnectionID);
  const c = subs.get(id);
  if (!c) return say(`  no sub-link for ${id}`);
  const media = splitFrames(readHead(path.join(CAP, "conn7-n2c.bin"), 2_000_000)).frames.filter((f) => f[0] === 0xbc).slice(0, 200);
  say(`  MEDIA: ${media.length} captured bc frames on sub${id} via ${c.layer}`);
  let i = 0;
  const t = setInterval(() => { if (i >= media.length || c.raw.destroyed) { clearInterval(t); say(`  MEDIA: sent ${i} frames; sub wire out so far ${c.raw.bytesWritten} B`); return; } c.io.write(media[i++]); }, 20);
}

say(`fake recorder v6 -> SDK ${SDK_HOST}:${SDK_PORT}, mode=${MODE}, env TLS-related: SUB_TLS_CLIENT=${process.env.SUB_TLS_CLIENT || 0}`);
openConn("main", mainHandler, REG_FRAME);
setTimeout(() => { say("time limit reached; exiting"); process.exit(0); }, Number(process.env.FAKE_SECONDS || 40) * 1000);
