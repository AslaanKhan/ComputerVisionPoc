// Preamble-injection relay (raw pipe). The SDK does its OWN TLS (emTLSCap=4). We only
// inject the ae preamble and swallow the NVR's pre-TLS 'be' response, then pipe bytes
// transparently so the SDK's TLS + inner login run end-to-end with the NVR.
//   SDK(TLS4) --> [relay :25099] --(inject ae, eat be, then raw pipe)--> NVR 25001
const net = require("node:net");

const NVR_HOST = process.argv[2] || "192.168.1.5";
const NVR_PORT = Number(process.argv[3] || 25001);
const LISTEN = Number(process.argv[4] || 25099);
const PREAMBLE = Buffer.from(
  "ae07006000000000000000000000000000000000000000000402000100002b00", "hex");
const t0 = Date.now();
const log = (...a) => console.log(`[+${((Date.now() - t0) / 1000).toFixed(3)}s]`, ...a);

const server = net.createServer((sdk) => {
  log(`SDK connected from ${sdk.remoteAddress}:${sdk.remotePort}`);
  let fromSdk = [];           // buffer SDK bytes until NVR pre-TLS handshake done
  let piping = false;
  const raw = net.connect(NVR_PORT, NVR_HOST, () => { log("-> NVR connected; sending preamble"); raw.write(PREAMBLE); });
  let pre = Buffer.alloc(0);

  sdk.on("data", (d) => { if (piping) raw.write(d); else { fromSdk.push(d); log(`buffered ${d.length}B from SDK (SNI/ClientHello head ${d.slice(0,8).toString("hex")})`); } });
  sdk.on("error", (e) => log(`SDK error: ${e.message}`));
  sdk.on("close", () => { log("SDK closed"); try { raw.end(); } catch {} });

  raw.on("data", (ch) => {
    if (piping) { try { sdk.write(ch); } catch {} return; }
    pre = Buffer.concat([pre, ch]);
    let off = 0;
    if (pre.length >= 6 && pre.slice(0, 6).every((b) => b === 0)) off += 6;
    if (pre.length >= off + 32) off += 32; else return;
    const leftover = pre.slice(off);
    log(`consumed ${off}B NVR pre-TLS response; entering raw-pipe (leftover ${leftover.length}B)`);
    piping = true;
    if (leftover.length) { try { sdk.write(leftover); } catch {} }   // any post-be bytes belong to SDK's TLS
    for (const c of fromSdk) raw.write(c);
    fromSdk = [];
  });
  raw.on("error", (e) => { log(`NVR raw error: ${e.message}`); try { sdk.destroy(); } catch {} });
  raw.on("close", () => { log("NVR closed"); try { sdk.end(); } catch {} });
});
server.listen(LISTEN, "127.0.0.1", () => log(`inject-relay on 127.0.0.1:${LISTEN} -> ${NVR_HOST}:${NVR_PORT}`));
