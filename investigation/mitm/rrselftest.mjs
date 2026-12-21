// Offline self-test of rrelay.mjs: fake KVMS listener (TLS client) and fake NVR (dials, TLS server).
import net from "node:net"; import tls from "node:tls"; import fs from "node:fs"; import path from "node:path";
import { spawn } from "node:child_process"; import { fileURLToPath } from "node:url"; import assert from "node:assert/strict";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = fs.readFileSync(path.join(HERE, "key.pem")); const CERT = fs.readFileSync(path.join(HERE, "cert.pem"));
const fr = (c, p = Buffer.alloc(0)) => { const h = Buffer.alloc(32); h[0] = c; h.writeUInt32LE(p.length, 4); return Buffer.concat([h, p]); };
let kvGot = null;
const kv = net.createServer((s) => {
  s.once("data", () => { s.write(fr(0xae)); s.once("data", () => {
    const t = tls.connect({ socket: s, rejectUnauthorized: false });
    t.on("secureConnect", () => t.write(fr(0xf6, Buffer.from('{"method":"x","password":"secret"}'))));
    t.on("data", (d) => { kvGot = d; });
  }); });
}).listen(36001, "127.0.0.1");
const relay = spawn(process.execPath, [path.join(HERE, "rrelay.mjs"), "36000", "127.0.0.1", "36001"], { stdio: ["ignore", "pipe", "inherit"] });
let out = ""; await new Promise((r) => relay.stdout.on("data", (d) => { const m = /output (.+)\n/.exec(String(d)); if (m) { out = m[1]; r(); } }));
const n = net.connect(36000, "127.0.0.1"); await new Promise((r) => n.on("connect", r));
n.write(fr(0xb4, Buffer.from("NVR001")));
await new Promise((r) => n.once("data", r)); n.write(fr(0xbe));
const t = new tls.TLSSocket(n, { isServer: true, key: KEY, cert: CERT });
const got = await new Promise((r) => t.on("data", r));
assert.equal(got[0], 0xf6); t.write(fr(0xbc, Buffer.from("CPAVxx")));
await new Promise((r) => setTimeout(r, 500));
assert.equal(kvGot?.[0], 0xbc);
relay.kill(); kv.close(); n.destroy();
const lg = fs.readFileSync(path.join(out, "capture.log"), "utf8");
assert.ok(lg.includes("KVMS started TLS")); assert.ok(!lg.includes("secret"));
fs.rmSync(out, { recursive: true, force: true });
console.log("rrelay selftest OK");
