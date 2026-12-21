// E-V7 fake recorder: the E-V6 fake (ev6/fake_recorder6.mjs) extended to follow the Dahua NetSDK
// through recordings search, playback, download and talk over Auto Connect.
// Loopback only (127.0.0.1:<sdkPort>, never 7000). It never contacts any real recorder.
//
// Every reply is tagged in the log with where it came from:
//   [CAPTURED]  bytes from our own earlier KVMS capture of our own NVR (as in E-V4/E-V6)
//   [REAL-EV5]  format seen from the real recorder in E-V5 (RegSubLink reply, dial-back b4)
//   [GUESS]     made up so the SDK proceeds. NOT observed from the real recorder. Must be confirmed
//               by the KVMS capture (parity-plan 1.2) before the app relies on the reply shape.
// Usage: node fake_recorder7.mjs [sdkPort=17000]
// Env: FAKE_SECONDS (default 40), MEDIA_FRAMES (bc frames sent per stream, default 150),
//      NO_GUESS=<comma list of guess keys to disable> (to see what the SDK does without them)
//      NO_FILES=1 (the file search finds nothing)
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
if (SDK_PORT === 7000) throw new Error("isolation rule: never 7000");
const FAKE_SESSION = 0x0abc1234;
const MEDIA_FRAMES = Number(process.env.MEDIA_FRAMES || 150);
const NO_GUESS = new Set((process.env.NO_GUESS || "").split(",").filter(Boolean));
const TLS_CTX = tls.createSecureContext({
  key: fs.readFileSync(path.join(HERE, "..", "ev6", "testcert", "fake-key.pem")),
  cert: fs.readFileSync(path.join(HERE, "..", "ev6", "testcert", "fake-cert.pem")),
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
  const txt = d.text ? `\n    txt: ${maskText(JSON.stringify(d.text)).replace(/salt:[0-9A-F]{16,}/g, "salt:<hex masked>")}` : "";
  say(`${tag} cmd=0x${d.cmd} len=${d.payloadLen}\n    hdr: ${d.headerHex}${txt}${d.hex64 && !d.text ? `\n    hex64: ${d.hex64}` : ""}`);
}

// ---------------------------------------------------------------- connections
const conns = [];
function openConn(name, onFrame, firstBytes, opts = {}) {
  const raw = net.connect(SDK_PORT, SDK_HOST);
  const c = { name, raw, io: raw, layer: "plain", rx: Buffer.alloc(0), gotAny: false, quiet: false, inBytes: 0 };
  conns.push(c);
  c.send = (buf, why = "") => { if (!c.quiet) logFrame(`${name} [${c.layer}] >>SDK ${why}`, buf); c.io.write(buf); };

  const onPlain = (chunk) => {
    if (!c.gotAny) say(`${name}: first bytes from SDK (${chunk.length} B): ${chunk.subarray(0, 64).toString("hex")}`);
    if (c.rx.length === 0 && chunk[0] === 0x16 && chunk[1] === 0x03) {
      say(`${name}: SDK sent a TLS ClientHello -> fake becomes TLS SERVER`);
      raw.removeListener("data", onPlain); raw.pause(); raw.unshift(chunk);
      return upgrade(true);
    }
    c.gotAny = true;
    consume(chunk);
  };
  const consume = (chunk) => {
    c.inBytes += chunk.length;
    c.rx = Buffer.concat([c.rx, chunk]);
    const { frames: fs2, rest, broken } = splitFrames(c.rx);
    if (broken) { say(`${name} [${c.layer}]: UNFRAMED bytes from SDK (${c.rx.length} B): ${c.rx.subarray(0, 64).toString("hex")}`); c.rx = Buffer.alloc(0); return; }
    c.rx = Buffer.from(rest);
    for (const f of fs2) { logFrame(`${name} [${c.layer}] <<SDK`, f); onFrame(f, c.send, c); }
  };
  const upgrade = (asServer) => {
    const t = asServer ? new tls.TLSSocket(raw, { isServer: true, secureContext: TLS_CTX }) : tls.connect({ socket: raw, rejectUnauthorized: false });
    c.io = t; c.layer = "tls-handshaking"; c.rx = Buffer.alloc(0);
    t.on(asServer ? "secure" : "secureConnect", () => { c.layer = "tls"; say(`${name}: TLS up ${t.getProtocol()}`); });
    t.on("data", (d) => { c.gotAny = true; consume(d); });
    t.on("error", (e) => say(`${name}: TLS error ${e.code || ""} ${e.message}`));
  };
  c.startTlsClient = () => { say(`${name}: fake starts TLS as CLIENT`); raw.removeListener("data", onPlain); upgrade(false); };
  raw.on("connect", () => { say(`${name}: connected (local ${raw.localPort})`); if (firstBytes) c.send(firstBytes, "(first) [REAL-EV5 shape]"); opts.onConnect?.(c); });
  raw.on("data", onPlain);
  raw.on("close", () => say(`${name}: closed (wire in ${raw.bytesRead} B, out ${raw.bytesWritten} B)`));
  raw.on("error", (e) => say(`${name}: error ${e.message}`));
  return c;
}

// ---------------------------------------------------------------- guessed RPC replies
// Each entry: method regex -> (request json, state) => { params?, result } . All are [GUESS].
// Shapes follow Dahua's public RPC2 conventions (factory.create -> object id; find/next/close).
let nextObject = 91000001;
const fakeFiles = (ch) => [
  { Channel: ch, StartTime: "2026-12-20 10:00:00", EndTime: "2026-12-20 10:59:59", Type: "dav", Events: ["Timing"], Flags: ["Timing"], VideoStream: "Main", FilePath: "/mnt/dvr/2026-12-20/0/dav/10/10.00.00-10.59.59[R][0@0][0].dav", Length: 104857600, Duration: 3599, Disk: 3, Partition: 5, Cluster: 1234, CutLength: 104857600 },
  { Channel: ch, StartTime: "2026-12-20 11:00:00", EndTime: "2026-12-20 11:10:00", Type: "dav", Events: ["VideoMotion"], Flags: ["Event"], VideoStream: "Main", FilePath: "/mnt/dvr/2026-12-20/0/dav/11/11.00.00-11.10.00[M][0@0][0].dav", Length: 20971520, Duration: 600, Disk: 0, Partition: 0, Cluster: 1235, CutLength: 20971520 },
];
const finds = new Map();
const GUESS = {
  factory: [/\.factory\.(create|instance)$/, () => ({ result: nextObject++ })],
  findFile: [/^mediaFileFind\.findFile$/, (j) => { finds.set(j.object, { cond: j.params, served: false }); return { result: true }; }],
  getCount: [/^mediaFileFind\.getCount$/, () => ({ result: true, params: { count: 2 } })],
  findNextFile: [/^mediaFileFind\.findNextFiles?$/, (j) => {
    const st = finds.get(j.object) || { served: false, cond: {} };
    if (st.served || process.env.NO_FILES === "1") return { result: true, params: { found: 0 } };
    st.served = true; finds.set(j.object, st);
    const ch = st.cond?.condition?.Channel ?? 0;
    const infos = fakeFiles(ch).slice(0, j.params?.count ?? 100);
    return { result: true, params: { found: infos.length, infos } };
  }],
  listMethod: [/^mediaFileFind\.listMethod$/, () => ({ result: true, params: { method: ["mediaFileFind.factory.create", "mediaFileFind.factory.instance", "mediaFileFind.destroy", "mediaFileFind.findFile", "mediaFileFind.findNextFile", "mediaFileFind.findNextFiles", "mediaFileFind.getCount", "mediaFileFind.close", "mediaFileFind.listMethod"] } })],
  closeOrDestroy: [/^mediaFileFind\.(close|destroy)$/, () => ({ result: true })],
  genericTrue: [/^(RecordFinder|RecordManager|mediaFileFind|speak|talk|audio|devAudio|DevAudio|PlayBack|playback|Playback|LoadFile)\w*\./, () => ({ result: true, params: null })],
};

function replyRpc(j, send) {
  const tmpl = rpcReplyByMethod.get(j.method);
  let o; let src;
  if (tmpl) { o = jsonOf(tmpl); o.id = j.id; o.session = FAKE_SESSION; src = "[CAPTURED]"; }
  else {
    const hit = Object.entries(GUESS).find(([k, [re]]) => !NO_GUESS.has(k) && re.test(j.method));
    if (hit) { o = { id: j.id, ...hit[1][1](j), session: FAKE_SESSION }; src = `[GUESS:${hit[0]}]`; }
    else { o = { id: j.id, result: false, error: { code: 268894209, message: "fake: not in capture" }, session: FAKE_SESSION }; src = "[GUESS:error-fallback] UNKNOWN METHOD"; }
  }
  const body = Buffer.from(JSON.stringify(o) + "\n", "latin1");
  const h = hdr(0xf6, body.length); h.writeUInt32LE(j.id >>> 0, 8); h.writeUInt32LE(body.length, 16); h.writeUInt32LE(FAKE_SESSION, 24);
  send(Buffer.concat([h, body]), `(rpc) ${src}`);
}

// ---------------------------------------------------------------- f4 text commands
let nextConnectionId = 777001;
const subs = new Map();
function replyF4(req, send) {
  const pn = req.ParameterName || "";
  if (/RegSubLink/.test(pn)) {
    const id = nextConnectionId++;
    send(f4Frame({ TransactionID: req.TransactionID, Method: `${req.Method}Response`, ParameterName: pn, FaultCode: "OK", IP: "0.0.0.0", Port: 0, ConnectID: id, Use: req.Use }), "(RegSubLink reply) [REAL-EV5]");
    setTimeout(() => dialBack(id), 120);
    return;
  }
  if (/Monitor\.General/.test(pn)) {
    send(f4Frame({ ...pick(req, ["TransactionID", "ParameterName", "ConnectionID"]), Method: `${req.Method}Response`, FaultCode: "OK" }), "(monitor OK) [CAPTURED shape]");
    if (req.state === "1") startMedia(Number(req.ConnectionID), "monitor");
    return;
  }
  if (/ControlConnection\.Passive/.test(pn) && req.Method === "DeleteObject") {
    return send(f4Frame({ TransactionID: req.TransactionID, Method: "DeleteObjectResponse", ParameterName: pn, FaultCode: "OK" }), "(delete OK) [CAPTURED shape]");
  }
  // Seen in every login burst since E-V4; the fake never answered it there, so keep it unanswered.
  if (/Decode\.Cfg/.test(pn)) return say("  f4 Decode.Cfg -> no reply (as in E-V4/E-V6)");
  if (NO_GUESS.has("f4ok")) return say("  f4 not handled -> no reply (NO_GUESS f4ok)");
  // Anything else: echo the request's identifying fields with FaultCode OK. [GUESS]
  const echo = pick(req, ["TransactionID", "ParameterName", "ConnectionID", "SessionID", "ConnectID"]);
  send(f4Frame({ ...echo, Method: `${req.Method}Response`, FaultCode: "OK" }), "(generic f4 OK) [GUESS:f4ok]");
  if (req.ConnectionID && subs.has(Number(req.ConnectionID)) && /Play|Download|Record|Talk|Audio|File/i.test(pn + JSON.stringify(req))) {
    startMedia(Number(req.ConnectionID), pn);
  }
}

// Full f4 body (describeFrame shows only text; PlayBack.General carries an RPAC-128 part). Dummy
// credentials only, so nothing secret; the salt value is still masked.
function dumpF4(f) {
  const body = f.subarray(32);
  const asText = body.toString("latin1").replace(/salt:[0-9A-Fa-f]{8,}/g, "salt:<masked>");
  const nonPrint = [...body].filter((b) => (b < 0x20 || b > 0x7e) && b !== 0x0d && b !== 0x0a).length;
  if (/cipher:|content:/i.test(asText) || nonPrint) say(`    F4-FULL (${body.length} B, ${nonPrint} non-printable): ${JSON.stringify(asText)}`);
}

// ---------------------------------------------------------------- main session
function mainHandler(f, send, conn) {
  const cmd = f[0];
  if (cmd === 0xa0 || cmd === 0xae) {
    const step = f[27];
    if (conn.layer === "plain" && f[1] === 0x07 && f.length === 32) { const r = hdr(Number(process.env.PRE_REPLY_CMD || 0xb0)); r[3] = 0x78; r[8] = 0x01; r[9] = 0x0f; return send(r, "(pre-TLS reply; b0 for the SDK as in E-V6, the real CP Plus sends be)"); }
    if (step === 0x01 || (f.length === 32 && step !== 0x08)) {
      const body = Buffer.from("Realm:Login to fakefakefakefakefakefakefakefake\r\nRandom:123456789\r\n\r\n", "latin1");
      const h = hdr(0xb0, body.length); h[3] = 0x78; h[8] = 0x01; h[9] = 0x0e; h[10] = 0x04;
      return send(Buffer.concat([h, body]), "(realm reply) [CAPTURED shape]");
    }
    const r = withCmd(loginReplyTemplate, 0xb0);
    r.writeUInt32LE(FAKE_SESSION, 16);
    return send(r, "(login OK reply) [CAPTURED]");
  }
  if (cmd === 0xa1) return send(hdr(0xb1), "(keepalive) [CAPTURED shape]");
  if (cmd === 0xa4) { const r = b4ByType.get(f[8]); return r ? send(r, `(b4 type ${f[8]}) [CAPTURED]`) : say(`  no b4 for type ${f[8]}`); }
  if (cmd === 0x23) return send(firstOf(0xe3), "(e3) [CAPTURED]");
  if (cmd === 0x68) { const r = Buffer.from(firstOf(0x69)); f.copy(r, 8, 8, 16); return send(r, "(69) [CAPTURED]"); }
  if (cmd === 0xf6) { const j = jsonOf(f); return j ? replyRpc(j, send) : say("  f6 unparsable"); }
  if (cmd === 0xf4) { dumpF4(f); return replyF4(parseF4(f.subarray(32)), send); }
  if (cmd === 0x0a) return send(hdr(0x0b), "(logout ack) [GUESS]");
  say(`  UNHANDLED binary cmd 0x${cmd.toString(16)} on main -> no reply. full header: ${f.subarray(0, 32).toString("hex")}`);
}

// ---------------------------------------------------------------- dial-back sub-links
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
      if (/AckSubChannel/.test(q.ParameterName || "")) {
        return send(f4Frame({ TransactionID: q.TransactionID, Method: `${q.Method}Response`, ParameterName: q.ParameterName, SessionID: q.SessionID, ConnectionID: q.ConnectionID, FaultCode: "OK" }), "(AckSubChannel OK) [REAL-EV5]");
      }
      return replyF4(q, send);
    }
    if (f[0] === 0xf6) { const j = jsonOf(f); return j ? replyRpc(j, send) : say("  sub f6 unparsable"); }
    say(`  sub${id}: UNHANDLED 0x${f[0].toString(16)} len=${f.length - 32} header ${f.subarray(0, 32).toString("hex")}`);
  }, first);
  subs.set(id, c);
}

const readHead = (file, n) => { const fd = fs.openSync(file, "r"); const b = Buffer.alloc(n); const got = fs.readSync(fd, b, 0, n, 0); fs.closeSync(fd); return b.subarray(0, got); };
let mediaCache = null;
function startMedia(id, why) {
  const c = subs.get(id);
  if (!c) return say(`  no sub-link for ${id}`);
  if (c.media) return;
  mediaCache ||= splitFrames(readHead(path.join(CAP, "conn7-n2c.bin"), 3_000_000)).frames.filter((f) => f[0] === 0xbc);
  const media = mediaCache.slice(0, MEDIA_FRAMES);
  c.media = true;
  say(`  MEDIA [GUESS: live bc/CPAV frames stand in for recorded media]: ${media.length} frames on sub${id} via ${c.layer} (trigger: ${why})`);
  let i = 0;
  const t = setInterval(() => {
    if (i >= media.length || c.raw.destroyed) { clearInterval(t); say(`  MEDIA: sent ${i} frames on sub${id}; sub wire out ${c.raw.bytesWritten} B`); return; }
    c.io.write(media[i++]);
  }, 20);
}

say(`fake recorder v7 -> SDK ${SDK_HOST}:${SDK_PORT}; NO_GUESS=${[...NO_GUESS].join(",") || "-"}`);
openConn("main", mainHandler, REG_FRAME);
setTimeout(() => { say("time limit reached; exiting"); process.exit(0); }, Number(process.env.FAKE_SECONDS || 40) * 1000);
