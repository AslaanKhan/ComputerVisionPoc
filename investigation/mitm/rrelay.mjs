// Symmetric TLS-terminating relay for the Auto Connect capture (experiment E-V3).
//
//   NVR --dials--> [relay :7000] --dials--> KVMS Pro Lite (Auto Register listener, 127.0.0.1:<port>)
//
// Whoever sends a TLS ClientHello (0x16) first is treated as the TLS client: the relay is the TLS
// server towards it (our self-signed cert) and the TLS client towards the other side (no verify).
// Before TLS (and on connections that never use TLS) bytes are forwarded as-is and logged as
// frames. Every connection the NVR makes to :7000 is relayed, so a media dial-back is caught too.
//
// Output: ./captures/rr-<stamp>/capture.log, frames.jsonl, conn<N>-<dir>.bin (dir = n2k / k2n)
// Usage: node rrelay.mjs <listenPort> <kvmsHost> <kvmsPort>
// Secrets: password-like JSON fields and the login hash are masked (see frames.mjs).
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import { splitFrames, maskFrameBytes, describeFrame, findAddressHints } from "./frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [listenArg = "7000", kHost = "127.0.0.1", kPortArg = "9500"] = process.argv.slice(2);
const LISTEN_PORT = Number(listenArg);
const K_PORT = Number(kPortArg);
const TLS_HANDSHAKE = 0x16;
const MEDIA_FULL_LOG = 5;

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const OUT = path.join(HERE, "captures", `rr-${stamp}`);
fs.mkdirSync(OUT, { recursive: true });
const logS = fs.createWriteStream(path.join(OUT, "capture.log"));
const idxS = fs.createWriteStream(path.join(OUT, "frames.jsonl"));
const KEY = fs.readFileSync(path.join(HERE, "key.pem"));
const CERT = fs.readFileSync(path.join(HERE, "cert.pem"));
const now = () => new Date().toISOString();
const log = (s) => logS.write(`[${now()}] ${s}\n`);

function sink(conn, dir) {
  const bin = fs.createWriteStream(path.join(OUT, `conn${conn}-${dir}.bin`));
  let buf = Buffer.alloc(0); let broken = false; let off = 0; let media = 0; let mediaBytes = 0;
  const w = (b) => { bin.write(b); const o = off; off += b.length; return o; };
  const one = (fr) => {
    const m = maskFrameBytes(fr); const o = w(m); const d = describeFrame(m);
    const isMedia = d.cmd === "bc";
    idxS.write(JSON.stringify({ t: now(), conn, dir, cmd: d.cmd, len: fr.length, off: o }) + "\n");
    if (isMedia) { media++; mediaBytes += fr.length; if (media > MEDIA_FULL_LOG) { if (media % 500 === 0) log(`conn ${conn} ${dir} media ${media} frames ${mediaBytes}B`); return; } }
    log(`conn ${conn} ${dir} FRAME cmd=0x${d.cmd} payload=${d.payloadLen}B`);
    log(`    hdr: ${d.headerHex}`);
    if (d.text) log(`    txt: ${d.text.replace(/\r?\n/g, "\\n")}`);
    if (d.hex64) log(`    hex64: ${d.hex64}`);
    for (const h of findAddressHints(d.text)) log(`    HINT ${h}`);
  };
  return {
    push(c) {
      if (broken) { w(c); log(`conn ${conn} ${dir} RAW ${c.length}B ${c.subarray(0, 48).toString("hex")}`); return; }
      buf = Buffer.concat([buf, c]);
      const r = splitFrames(buf); r.frames.forEach(one); buf = Buffer.from(r.rest);
      if (r.broken) { broken = true; log(`conn ${conn} ${dir} framing lost -> raw`); w(buf); buf = Buffer.alloc(0); }
    },
    close() { if (buf.length) w(buf); if (media) log(`conn ${conn} ${dir} media total ${media} frames ${mediaBytes}B`); bin.end(); },
  };
}

function wrap(sock, initial) {
  sock.removeAllListeners("data");
  const d = new Duplex({
    read() { sock.resume(); },
    write(c, _e, cb) { sock.write(c, cb); },
    final(cb) { sock.end(); cb(); },
    destroy(err, cb) { sock.destroy(); cb(err); },
  });
  if (initial?.length) d.push(initial);
  sock.on("data", (c) => { if (!d.push(c)) sock.pause(); });
  sock.on("end", () => d.push(null));
  sock.on("close", () => d.destroy());
  return d;
}

let seq = 0;
net.createServer((nvr) => {
  const id = ++seq;
  log(`=== conn ${id}: NVR ${nvr.remoteAddress}:${nvr.remotePort} -> relay :${LISTEN_PORT} -> KVMS ${kHost}:${K_PORT} ===`);
  const kv = net.connect(K_PORT, kHost, () => log(`conn ${id}: connected to KVMS`));
  const n2k = sink(id, "n2k"); const k2n = sink(id, "k2n");
  let closed = false; let tlsStarted = false;
  const pending = { nvr: [], kv: [] };
  let kvUp = false;
  kv.on("connect", () => { kvUp = true; pending.nvr.forEach((c) => kv.write(c)); pending.nvr = []; });
  const end = (why) => { if (closed) return; closed = true; log(`conn ${id}: closing (${why})`); n2k.close(); k2n.close(); nvr.destroy(); kv.destroy(); };
  nvr.on("error", (e) => log(`conn ${id}: nvr error ${e.message}`)); kv.on("error", (e) => log(`conn ${id}: kvms error ${e.message}`));
  nvr.on("close", () => end("nvr closed")); kv.on("close", () => end("kvms closed"));

  const startTls = (clientSide, serverSide, initial, clientName) => {
    tlsStarted = true;
    log(`conn ${id}: ${clientName} started TLS (it is the TLS client); terminating both sides`);
    serverSide.removeAllListeners("data");
    const asServer = new tls.TLSSocket(wrap(clientSide, initial), { isServer: true, key: KEY, cert: CERT });
    const asClient = tls.connect({ socket: wrap(serverSide, Buffer.alloc(0)), rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
    asServer.on("secure", () => log(`conn ${id}: TLS with ${clientName} up (${asServer.getProtocol()})`));
    asClient.on("secureConnect", () => log(`conn ${id}: TLS with the other side up (${asClient.getProtocol()})`));
    const fromNvr = clientName === "NVR" ? asServer : asClient;
    const fromKv = clientName === "NVR" ? asClient : asServer;
    fromNvr.on("data", (d) => { n2k.push(d); fromKv.write(d); });
    fromKv.on("data", (d) => { k2n.push(d); fromNvr.write(d); });
    [asServer, asClient].forEach((s) => { s.on("error", (e) => log(`conn ${id}: TLS error ${e.message}`)); s.on("close", () => end("TLS closed")); });
  };

  nvr.on("data", (d) => {
    if (tlsStarted) return;
    if (d[0] === TLS_HANDSHAKE) return startTls(nvr, kv, d, "NVR");
    n2k.push(d);
    if (kvUp) kv.write(d); else pending.nvr.push(d);
  });
  kv.on("data", (d) => {
    if (tlsStarted) return;
    if (d[0] === TLS_HANDSHAKE) return startTls(kv, nvr, d, "KVMS");
    k2n.push(d); nvr.write(d);
  });
}).listen(LISTEN_PORT, "0.0.0.0", () => {
  log(`reverse relay listening on 0.0.0.0:${LISTEN_PORT} -> ${kHost}:${K_PORT}`);
  process.stdout.write(`reverse relay on :${LISTEN_PORT} -> ${kHost}:${K_PORT}; output ${OUT}\n`);
});
process.on("uncaughtException", (e) => log(`uncaught ${e.stack || e.message}`));
