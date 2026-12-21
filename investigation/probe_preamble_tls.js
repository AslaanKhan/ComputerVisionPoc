// No-SDK go/no-go probe: replicate the CP Plus web plugin's accepted handshake on 25001.
//   1) TCP connect
//   2) send the captured 32-byte 0xae preamble
//   3) consume the NVR's pre-TLS response (6-byte ack + 32-byte header seen in capture)
//   4) start a standard TLS 1.2 handshake over the same socket
//   5) report whether the NVR returns a ServerHello + certificate.
// No credentials, no login attempted. Read-only w.r.t. the device (no config change).
const net = require("node:net");
const tls = require("node:tls");

const HOST = process.argv[2] || "192.168.1.5";
const PORT = Number(process.argv[3] || 25001);
// exact preamble the working client sent (handshake-evidence.md)
const PREAMBLE = Buffer.from(
  "ae07006000000000000000000000000000000000000000000402000100002b00", "hex");
const HDR = 32;                 // the NVR's 0xbe response header; an optional 6-byte all-zero ack may precede it
const OVERALL_TIMEOUT_MS = 12000;

const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(3)}s]`, ...a);
const t0 = Date.now();
let pre = Buffer.alloc(0);
let phase = "connecting";

const sock = net.connect(PORT, HOST);
sock.setTimeout(OVERALL_TIMEOUT_MS);

const fail = (why) => { log("NO-GO:", why); try { sock.destroy(); } catch {} process.exit(2); };

sock.on("timeout", () => fail(`socket idle ${OVERALL_TIMEOUT_MS}ms in phase '${phase}'`));
sock.on("error", (e) => fail(`socket error in phase '${phase}': ${e.message}`));

sock.once("connect", () => {
  log(`TCP connected to ${HOST}:${PORT}; sending 32-byte 0xae preamble`);
  phase = "awaiting-pretls";
  sock.write(PREAMBLE);
});

sock.on("data", onPreTls);

function onPreTls(chunk) {
  pre = Buffer.concat([pre, chunk]);
  log(`pre-TLS bytes so far: ${pre.length} (${chunk.slice(0, 16).toString("hex")} ...)`);
  // optional leading 6-byte all-zero ack, then the 32-byte 0xbe header
  const ackLen = (pre.length >= 6 && pre.slice(0, 6).every((b) => b === 0)) ? 6 : 0;
  const need = ackLen + HDR;
  if (pre.length < need) return;
  sock.removeListener("data", onPreTls);
  sock.pause();
  const consumed = pre.slice(0, need);
  const leftover = pre.slice(need);
  log(`consumed ${need}-byte pre-TLS response (ack=${ackLen}): ${consumed.toString("hex")}`);
  if (leftover.length) log(`NOTE: ${leftover.length} extra byte(s) already present before TLS: ${leftover.toString("hex")}`);
  startTls();
}

function startTls() {
  phase = "tls-handshake";
  log("starting TLS 1.2 ClientHello over the socket");
  const tsock = tls.connect({
    socket: sock,
    rejectUnauthorized: false,            // device uses a self-signed cert
    minVersion: "TLSv1.2",
    maxVersion: "TLSv1.2",
  });
  tsock.setTimeout(OVERALL_TIMEOUT_MS);
  tsock.on("timeout", () => fail(`TLS handshake idle ${OVERALL_TIMEOUT_MS}ms`));
  tsock.on("error", (e) => fail(`TLS error: ${e.message}`));
  tsock.once("secureConnect", () => {
    const cert = tsock.getPeerCertificate() || {};
    const cipher = tsock.getCipher() || {};
    log("GO: TLS handshake COMPLETED. The NVR accepted preamble+TLS.");
    log(`    protocol : ${tsock.getProtocol()}`);
    log(`    cipher   : ${cipher.name} (${cipher.version})`);
    log(`    cert subj: ${JSON.stringify(cert.subject || {})}`);
    log(`    cert issr: ${JSON.stringify(cert.issuer || {})}`);
    log(`    validity : ${cert.valid_from} -> ${cert.valid_to}`);
    try { tsock.end(); } catch {}
    process.exit(0);
  });
}
