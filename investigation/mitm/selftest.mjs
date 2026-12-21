// Offline self-test of relay.mjs against a fake NVR (no device needed).
// Starts a fake NVR on :35002, the relay on :35001 -> :35002, then a fake client that sends the
// ae preamble, does TLS, sends a masked-login-like frame and a JSON frame, and reads echoes.
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { splitFrames, maskText, maskFrameBytes } from "./frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEY = fs.readFileSync(path.join(HERE, "key.pem"));
const CERT = fs.readFileSync(path.join(HERE, "cert.pem"));
const frame = (cmd, payload) => { const h = Buffer.alloc(32); h[0] = cmd; h.writeUInt32LE(payload.length, 4); return Buffer.concat([h, payload]); };

// unit checks
assert.equal(maskText('{"password":"x1","userName":"admin"}'), '{"password":"***","userName":"admin"}');
assert.equal(maskText("admin&&0123456789ABCDEF0123456789ABCDEF"), "admin&&***");
const login = frame(0xae, Buffer.from("admin&&0123456789ABCDEF0123456789ABCDEF"));
assert.ok(!maskFrameBytes(login).toString("latin1").includes("0123"));
assert.equal(maskFrameBytes(login).length, login.length);
const two = Buffer.concat([frame(0xf6, Buffer.from("{}")), frame(0xbc, Buffer.from("DHAVxxxx"))]);
const r = splitFrames(Buffer.concat([two, Buffer.from([1, 2, 3])]));
assert.equal(r.frames.length, 2); assert.equal(r.rest.length, 3); assert.equal(r.broken, false);

// fake NVR: ae preamble -> 6-byte ack + be header, then TLS server echoing frames
const fake = net.createServer((s) => {
  s.once("data", () => {
    const be = Buffer.alloc(32); be[0] = 0xbe; be[3] = 0x78;
    s.write(Buffer.concat([Buffer.alloc(6), be]));
    const t = new tls.TLSSocket(s, { isServer: true, key: KEY, cert: CERT });
    t.on("data", (d) => t.write(d));
  });
}).listen(35002, "127.0.0.1");

const relay = spawn(process.execPath, [path.join(HERE, "relay.mjs"), "35001:127.0.0.1:35002"], { stdio: ["ignore", "pipe", "inherit"] });
let outDir = "";
await new Promise((res) => relay.stdout.on("data", (d) => { const m = /output (.+)\n/.exec(String(d)); if (m) { outDir = m[1]; res(); } }));

const c = net.connect(35001, "127.0.0.1");
await new Promise((res) => c.on("connect", res));
const pre = Buffer.alloc(32); pre[0] = 0xae; pre[1] = 0x07; pre[3] = 0x60;
c.write(pre);
let got = Buffer.alloc(0);
await new Promise((res) => { const on = (d) => { got = Buffer.concat([got, d]); if (got.length >= 38) { c.removeListener("data", on); res(); } }; c.on("data", on); });
assert.equal(got[6], 0xbe);
const t = tls.connect({ socket: c, rejectUnauthorized: false });
await new Promise((res) => t.on("secureConnect", res));
const msgs = Buffer.concat([login, frame(0xf6, Buffer.from('{"method":"x","params":{"Password":"zz","port":554}}'))]);
t.write(msgs);
let echo = Buffer.alloc(0);
await new Promise((res) => t.on("data", (d) => { echo = Buffer.concat([echo, d]); if (echo.length >= msgs.length) res(); }));
assert.ok(echo.equals(msgs), "relay must forward bytes unmodified");
t.end();
await new Promise((r2) => setTimeout(r2, 500));
relay.kill(); fake.close();

const logText = fs.readFileSync(path.join(outDir, "capture.log"), "utf8");
assert.ok(!logText.includes("0123456789ABCDEF"), "hash must be masked in log");
assert.ok(!logText.includes('"zz"'), "password must be masked in log");
assert.ok(logText.includes("client<->relay TLS up"));
const bin = fs.readFileSync(path.join(outDir, "conn1-c2n.bin"));
assert.ok(!bin.toString("latin1").includes("0123456789ABCDEF"), "hash must be masked in bin");
fs.rmSync(outDir, { recursive: true, force: true });
process.stdout.write("selftest OK\n");
