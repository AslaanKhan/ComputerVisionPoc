// Auto Connect handshake test. We LISTEN on :7000; the NVR dials us. Observed: it sends
// nothing and waits for the platform to speak first. Strategies (argv[2]):
//   observe  - send nothing, log whatever the NVR sends, keep socket open 20s
//   preamble - send the 0xae preamble, read response, then TLS 1.2 as client
//   tls      - start TLS 1.2 as client immediately (no preamble)
// No credentials, no device config change. Logs exactly what happens.
const net = require("node:net");
const tls = require("node:tls");

const STRAT = process.argv[2] || "preamble";
const t0 = Date.now();
const ts = () => `+${((Date.now() - t0) / 1000).toFixed(3)}s`;
const log = (...a) => console.log(`[${ts()}]`, ...a);
const hex = (b, n = 64) => b.slice(0, n).toString("hex") + (b.length > n ? " ..." : "");
const asc = (b, n = 64) => [...b.slice(0, n)].map((x) => (x >= 32 && x < 127 ? String.fromCharCode(x) : ".")).join("");
const PREAMBLE = Buffer.from(
  "ae07006000000000000000000000000000000000000000000402000100002b00", "hex");

let done = false;
let attempts = 0;
const MAX_ATTEMPTS = 8;
const stop = (v, d) => { if (done) return; done = true; log(`FINAL[${STRAT}]: ${v}${d ? " — " + d : ""}`); setTimeout(() => process.exit(0), 100); };
// per-connection outcome; only a GO stops the whole test
const attemptResult = (v, d) => {
  log(`  attempt ${attempts} ${v}${d ? ": " + d : ""}`);
  if (v === "GO") stop("GO", d);
  else if (attempts >= MAX_ATTEMPTS) stop("NO-GO", `no GO in ${attempts} attempts; last: ${d}`);
};

const startTlsClient = (sock, buf) => {
  let off = 0;
  if (buf.length >= 6 && buf.slice(0, 6).every((b) => b === 0)) off += 6;
  if (buf.length >= off + 32) off += 32;
  log(`starting TLS (client) after consuming ${off}B of ${buf.length}B; leftover=${buf.length - off}`);
  sock.removeAllListeners("data");
  sock.pause();
  const tsock = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  let settled = false;
  const once = (fn) => { if (!settled) { settled = true; fn(); } };
  tsock.setTimeout(8000);
  tsock.on("timeout", () => once(() => attemptResult("no-go", "TLS handshake timed out")));
  tsock.on("error", (e) => once(() => attemptResult("no-go", "TLS error: " + e.message)));
  tsock.once("secureConnect", () => once(() => {
    const c = tsock.getPeerCertificate() || {}, ci = tsock.getCipher() || {};
    log(`TLS OK proto=${tsock.getProtocol()} cipher=${ci.name} subj=${JSON.stringify(c.subject || {})} issuer=${JSON.stringify(c.issuer || {})}`);
    attemptResult("GO", "preamble+TLS completed over the Auto Connect socket");
    try { tsock.end(); } catch {}
  }));
};

const server = net.createServer((sock) => {
  if (done) { try { sock.destroy(); } catch {} return; }
  attempts += 1;
  const n = attempts;
  log(`NVR connected from ${sock.remoteAddress}:${sock.remotePort}  [attempt ${n}, strategy=${STRAT}]`);
  let buf = Buffer.alloc(0);
  let acted = false;
  let tlsStarted = false;
  const go = () => { if (!tlsStarted && !done) { tlsStarted = true; startTlsClient(sock, buf); } };
  sock.on("data", (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    log(`<= NVR sent ${chunk.length}B: ${hex(chunk)} | ${asc(chunk)}`);
    if (STRAT === "preamble" && !acted) { acted = true; setTimeout(go, 300); }
  });
  sock.on("error", (e) => log(`attempt ${n} socket error: ${e.message}`));
  sock.on("close", () => { if (!tlsStarted) attemptResult("no-go", `NVR closed the socket (got ${buf.length}B, no TLS)`); });

  if (STRAT === "observe") {
    log("observing only; sending nothing");
  } else if (STRAT === "preamble") {
    log("=> sending 0xae preamble"); sock.write(PREAMBLE);
    setTimeout(go, 1500); // if NVR sends no response, still try TLS
  } else if (STRAT === "tls") {
    setTimeout(go, 50);
  }
});

server.listen(7000, "0.0.0.0", () => log(`listening on :7000 [strategy=${STRAT}]; waiting for NVR...`));
setTimeout(() => stop("TIMEOUT", `no GO within time (${attempts} attempts)`), 120000);
