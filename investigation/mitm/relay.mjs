// TLS-terminating relay to observe a CP Plus client (KVMS Pro Lite) talking to OUR OWN NVR.
//
//   KVMS --(ae preamble, TLS)--> [relay 127.0.0.1:25001] --(ae preamble, TLS)--> NVR 192.168.1.5:25001
//
// Per connection:
//   1. Plaintext: forward the client's 32-byte `ae` preamble to the NVR, and the NVR's `be` reply
//      (optionally led by a 6-byte zero ack) back to the client.
//   2. If the client then starts TLS (0x16), terminate TLS on both sides (our self-signed cert to
//      the client, unverified TLS to the NVR), and log/forward the decrypted frames.
//   3. A connection that does not start with `ae`, or does not go to TLS, is forwarded raw and
//      its plaintext frames are logged the same way.
//
// Output (one folder per run, under ./captures/<stamp>/):
//   capture.log            readable log: header hex, JSON text (secrets masked), binary first 64 B
//   frames.jsonl           one line per frame: time, conn, dir, cmd, len, offset into the .bin
//   conn<N>-<dir>.bin      decrypted stream per connection and direction (login hash masked)
//
// Usage:  node relay.mjs [spec ...]
//   spec = listenPort:targetHost:targetPort   (default 25001:192.168.1.5:25001)
//   e.g.   node relay.mjs 25001:192.168.1.5:25001 37777:192.168.1.5:37777
// Never logs credentials: password-like JSON values and the login hash are masked.

import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { splitFrames, maskFrameBytes, describeFrame, findAddressHints, HEADER_LEN } from "./frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LISTEN_HOST = "127.0.0.1";
const MEDIA_FULL_LOG_FRAMES = 5;
const MEDIA_SUMMARY_MS = 5000;
const ZERO_ACK_LEN = 6;
const TLS_HANDSHAKE_BYTE = 0x16;
const PREAMBLE_BYTE = 0xae;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = path.join(HERE, "captures", stamp);
fs.mkdirSync(OUT, { recursive: true });
const logStream = fs.createWriteStream(path.join(OUT, "capture.log"), { flags: "a" });
const indexStream = fs.createWriteStream(path.join(OUT, "frames.jsonl"), { flags: "a" });
const KEY = fs.readFileSync(path.join(HERE, "key.pem"));
const CERT = fs.readFileSync(path.join(HERE, "cert.pem"));

const now = () => new Date().toISOString();
const log = (line) => logStream.write(`[${now()}] ${line}\n`);

function parseSpecs(argv) {
  const specs = argv.length ? argv : ["25001:192.168.1.5:25001"];
  return specs.map((s) => {
    const [listenPort, host, targetPort] = s.split(":");
    const spec = { listenPort: Number(listenPort), host, targetPort: Number(targetPort) };
    if (!spec.listenPort || !spec.host || !spec.targetPort) throw new Error(`bad spec: ${s}`);
    return spec;
  });
}

// ---------- per-direction frame logger + .bin writer ----------
function makeDirectionSink(connId, dir) {
  const bin = fs.createWriteStream(path.join(OUT, `conn${connId}-${dir}.bin`));
  let buf = Buffer.alloc(0);
  let broken = false;
  let binOffset = 0;
  let mediaCount = 0;
  let mediaBytes = 0;
  let lastSummary = Date.now();

  const writeBin = (b) => { bin.write(b); const off = binOffset; binOffset += b.length; return off; };

  function logFrame(frame) {
    const masked = maskFrameBytes(frame);
    const off = writeBin(masked);
    const d = describeFrame(masked);
    indexStream.write(JSON.stringify({ t: now(), conn: connId, dir, cmd: d.cmd, len: frame.length, off, media: d.media || null }) + "\n");
    if (d.media) {
      mediaCount++; mediaBytes += frame.length;
      if (mediaCount > MEDIA_FULL_LOG_FRAMES) {
        if (Date.now() - lastSummary > MEDIA_SUMMARY_MS) {
          log(`conn ${connId} ${dir} MEDIA summary: ${mediaCount} frames, ${mediaBytes} B so far`);
          lastSummary = Date.now();
        }
        return;
      }
    }
    log(`conn ${connId} ${dir} FRAME cmd=0x${d.cmd} payload=${d.payloadLen}B${d.media ? ` ${d.media}` : ""}`);
    log(`    hdr: ${d.headerHex}`);
    if (d.text) log(`    txt: ${d.text.replace(/\r?\n/g, "\\n")}`);
    if (d.hex64) log(`    hex64: ${d.hex64}`);
    for (const h of findAddressHints(d.text)) log(`    HINT address/port in payload: ${h}`);
  }

  return {
    push(chunk) {
      if (broken) { writeBin(chunk); log(`conn ${connId} ${dir} RAW ${chunk.length}B hex64=${chunk.subarray(0, 64).toString("hex")}`); return; }
      buf = Buffer.concat([buf, chunk]);
      const r = splitFrames(buf);
      r.frames.forEach(logFrame);
      buf = Buffer.from(r.rest);
      if (r.broken) {
        broken = true;
        log(`conn ${connId} ${dir} framing lost (len@4 absurd); switching to raw logging`);
        writeBin(buf); buf = Buffer.alloc(0);
      }
    },
    close() {
      if (buf.length) { writeBin(buf); log(`conn ${connId} ${dir} ${buf.length}B unframed tail at close`); }
      if (mediaCount) log(`conn ${connId} ${dir} MEDIA total: ${mediaCount} frames, ${mediaBytes} B`);
      bin.end();
    },
  };
}

// Wrap a net.Socket whose first bytes were already read, so TLS can start from them.
function wrapWithInitial(sock, initial) {
  sock.removeAllListeners("data");
  const d = new Duplex({
    read() { sock.resume(); },
    write(chunk, _enc, cb) { sock.write(chunk, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  if (initial.length) d.push(initial);
  sock.on("data", (c) => { if (!d.push(c)) sock.pause(); });
  sock.on("end", () => d.push(null));
  sock.on("close", () => d.destroy());
  return d;
}

// ---------- one relayed connection ----------
let connCounter = 0;

function handleConnection(client, spec) {
  const id = ++connCounter;
  log(`=== conn ${id}: ${client.remoteAddress}:${client.remotePort} -> :${spec.listenPort} (target ${spec.host}:${spec.targetPort}) ===`);
  const nvr = net.connect(spec.targetPort, spec.host, () => log(`conn ${id}: connected to target`));
  const c2n = makeDirectionSink(id, "c2n");
  const n2c = makeDirectionSink(id, "n2c");
  let clientBuf = Buffer.alloc(0);
  let nvrBuf = Buffer.alloc(0);
  let stage = "first";
  let closed = false;

  const closeAll = (why) => {
    if (closed) return;
    closed = true;
    log(`conn ${id}: closing (${why})`);
    c2n.close(); n2c.close();
    client.destroy(); nvr.destroy();
  };
  client.on("error", (e) => log(`conn ${id}: client error ${e.message}`));
  nvr.on("error", (e) => log(`conn ${id}: target error ${e.message}`));
  client.on("close", () => closeAll("client closed"));
  nvr.on("close", () => closeAll("target closed"));

  const startRaw = (why) => {
    stage = "raw";
    log(`conn ${id}: RAW forwarding (${why})`);
    client.removeAllListeners("data"); nvr.removeAllListeners("data");
    if (clientBuf.length) { c2n.push(clientBuf); nvr.write(clientBuf); clientBuf = Buffer.alloc(0); }
    if (nvrBuf.length) { n2c.push(nvrBuf); client.write(nvrBuf); nvrBuf = Buffer.alloc(0); }
    client.on("data", (d) => { c2n.push(d); nvr.write(d); });
    nvr.on("data", (d) => { n2c.push(d); client.write(d); });
  };

  const startTls = () => {
    stage = "tls";
    log(`conn ${id}: client started TLS; terminating on both sides`);
    nvr.removeAllListeners("data");
    const cTls = new tls.TLSSocket(wrapWithInitial(client, clientBuf), { isServer: true, key: KEY, cert: CERT });
    clientBuf = Buffer.alloc(0);
    const nTls = tls.connect({ socket: nvr, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
    cTls.on("secure", () => log(`conn ${id}: client<->relay TLS up (${cTls.getProtocol()} ${cTls.getCipher()?.name})`));
    nTls.on("secureConnect", () => log(`conn ${id}: relay<->target TLS up (${nTls.getProtocol()} ${nTls.getCipher()?.name})`));
    cTls.on("data", (d) => { c2n.push(d); nTls.write(d); });
    nTls.on("data", (d) => { n2c.push(d); cTls.write(d); });
    cTls.on("error", (e) => log(`conn ${id}: client TLS error ${e.message}`));
    nTls.on("error", (e) => log(`conn ${id}: target TLS error ${e.message}`));
    cTls.on("close", () => closeAll("client TLS closed"));
    nTls.on("close", () => closeAll("target TLS closed"));
  };

  // Stage "first": decide preamble vs raw.  Stage "awaitBe": relay the NVR's be reply.
  // Stage "afterBe": the client's next byte decides TLS vs raw.
  client.on("data", (d) => {
    clientBuf = Buffer.concat([clientBuf, d]);
    if (stage === "first") {
      if (clientBuf[0] !== PREAMBLE_BYTE) return startRaw(`first byte 0x${clientBuf[0].toString(16)} is not the ae preamble`);
      if (clientBuf.length < HEADER_LEN) return;
      const pre = clientBuf.subarray(0, HEADER_LEN);
      log(`conn ${id}: c2n PREAMBLE ${pre.toString("hex")}`);
      nvr.write(pre);
      clientBuf = Buffer.from(clientBuf.subarray(HEADER_LEN));
      stage = "awaitBe";
      if (clientBuf.length) log(`conn ${id}: WARN ${clientBuf.length}B from client before be reply (held)`);
      return;
    }
    if (stage === "afterBe") {
      if (clientBuf[0] === TLS_HANDSHAKE_BYTE) return startTls();
      return startRaw(`after preamble the client sent 0x${clientBuf[0].toString(16)}, not TLS`);
    }
  });

  nvr.on("data", (d) => {
    nvrBuf = Buffer.concat([nvrBuf, d]);
    if (stage === "first") return startRaw("target spoke first");
    if (stage !== "awaitBe") return;
    const skip = nvrBuf.length >= ZERO_ACK_LEN && nvrBuf.subarray(0, ZERO_ACK_LEN).every((b) => b === 0) ? ZERO_ACK_LEN : 0;
    if (nvrBuf.length < skip + HEADER_LEN) return;
    const need = skip + HEADER_LEN + nvrBuf.readUInt32LE(skip + 4);
    if (nvrBuf.length < need) return;
    const reply = nvrBuf.subarray(0, need);
    log(`conn ${id}: n2c PREAMBLE-REPLY ${reply.toString("hex")}`);
    client.write(reply);
    nvrBuf = Buffer.from(nvrBuf.subarray(need));
    stage = "afterBe";
    if (nvrBuf.length) return startRaw(`target sent ${nvrBuf.length}B after be`);
    if (clientBuf.length) client.emit("data", Buffer.alloc(0));
  });
}

// ---------- main ----------
const specs = parseSpecs(process.argv.slice(2));
for (const spec of specs) {
  const server = net.createServer((sock) => handleConnection(sock, spec));
  server.on("error", (e) => { log(`listener :${spec.listenPort} error: ${e.message}`); process.stderr.write(`listener :${spec.listenPort} error: ${e.message}\n`); });
  server.listen(spec.listenPort, LISTEN_HOST, () => {
    log(`listening on ${LISTEN_HOST}:${spec.listenPort} -> ${spec.host}:${spec.targetPort}`);
    process.stdout.write(`listening on ${LISTEN_HOST}:${spec.listenPort} -> ${spec.host}:${spec.targetPort}; output ${OUT}\n`);
  });
}
process.on("uncaughtException", (e) => log(`uncaught: ${e.stack || e.message}`));
