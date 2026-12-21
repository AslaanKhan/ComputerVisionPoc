// Confirm the inner DVRIP login framing inside TLS: send the realm/random REQUEST only
// (a0 01 ...), no credentials, and print whatever the NVR replies. Safe: no password,
// no login completion, no lockout. Based on verbatim mcw0/DahuaConsole net.py dahua_dvrip_login().
const net = require("node:net");
const tls = require("node:tls");

const HOST = process.argv[2] || "192.168.1.5";
const PORT = Number(process.argv[3] || 25001);
const PREAMBLE = Buffer.from(
  "ae07006000000000000000000000000000000000000000000402000100002b00", "hex");
// realm request: p32(0xa0010000,BE) + 20*0x00 + p64(0x050201010000a1aa,BE)
const REALM_REQ = Buffer.concat([
  Buffer.from([0xa0, 0x01, 0x00, 0x00]),
  Buffer.alloc(20),
  Buffer.from([0x05, 0x02, 0x01, 0x01, 0x00, 0x00, 0xa1, 0xaa]),
]);
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(3)}s]`, ...a);

const sock = net.connect(PORT, HOST);
sock.setTimeout(12000);
sock.on("timeout", () => { log("NO-GO: TCP idle"); process.exit(2); });
sock.on("error", (e) => { log("socket error:", e.message); process.exit(2); });
let pre = Buffer.alloc(0);
sock.once("connect", () => { log(`TCP ${HOST}:${PORT}; preamble`); sock.write(PREAMBLE); });
sock.on("data", onPre);
function onPre(ch) {
  pre = Buffer.concat([pre, ch]);
  let off = 0;
  if (pre.length >= 6 && pre.slice(0, 6).every((b) => b === 0)) off += 6;
  if (pre.length >= off + 32) off += 32; else return;
  sock.removeListener("data", onPre);
  sock.pause();
  startTls();
}
function startTls() {
  const t = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  t.setTimeout(12000);
  t.on("timeout", () => { log("NO-GO: no reply to a0 01 realm request (TLS idle)"); process.exit(2); });
  t.on("error", (e) => { log("TLS error:", e.message); process.exit(2); });
  t.once("secureConnect", () => {
    log(`TLS up (${t.getProtocol()}); sending a0 01 realm request (${REALM_REQ.length}B, no creds)`);
    run(t);
  });
}
function run(t) {
  let buf = Buffer.alloc(0);
  t.on("data", (ch) => {
    buf = Buffer.concat([buf, ch]);
    log(`<= ${ch.length}B`);
    if (buf.length < 32) return;
    const cmd = buf.slice(0, 2).toString("hex");
    const lenAt4 = buf.readUInt32LE(4);
    log(`reply header: ${buf.slice(0, 32).toString("hex")}`);
    log(`  cmd=0x${cmd}  lenAt4=${lenAt4}  (expect body text 'Login to <realm>')`);
    // body may be len bytes after the 32-byte header; print what we have
    const body = buf.slice(32);
    if (body.length) {
      log(`  body(${body.length}B) hex: ${body.slice(0, 96).toString("hex")}`);
      log(`  body text: ${JSON.stringify(body.slice(0, 200).toString("latin1"))}`);
      // try the mcw0 parse
      const s = body.toString("latin1");
      const i1 = s.indexOf("Login to"), i2 = s.indexOf("\r\n");
      if (i1 >= 0 && i2 > i1) {
        const realm = s.slice(i1, i2);
        const ri = s.lastIndexOf(":"), rn = s.lastIndexOf("\r\n");
        const random = s.slice(ri + 1, rn - 2);
        log(`  PARSED realm=${JSON.stringify(realm)} random=${JSON.stringify(random)}`);
        log("GO: DVRIP realm exchange works inside TLS. Ready for the login step (needs real creds).");
      }
    }
    setTimeout(() => { try { t.end(); } catch {} process.exit(0); }, 400);
  });
  t.write(REALM_REQ);
}
