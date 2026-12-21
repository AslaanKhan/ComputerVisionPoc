// H5 (LAN, one login): is the session bound to its socket? Can f4 control commands come from a
// different, never-logged-in socket? Informs an Auto Connect design with one NVR dial at a time.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_session_survival.mjs [host]
import net from "node:net";
import tls from "node:tls";
import { loginMain, f4Frame, parseF4, framedReader, isF4Method, say, proto } from "./cpplus_lab.mjs";
import { splitTransportFrames } from "./cpav.mjs";
const host = process.argv[2] || "192.168.1.5";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function tlsSocket() {
  const s = net.connect(25001, host); await new Promise((r, j) => { s.once("connect", r); s.once("error", j); });
  s.write(proto.PREAMBLE); let pre = Buffer.alloc(0);
  await new Promise((r) => { const on = (d) => { pre = Buffer.concat([pre, d]); if (proto.preTlsConsumed(pre)) { s.removeListener("data", on); r(); } }; s.on("data", on); });
  s.pause(); const t = tls.connect({ socket: s, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  await new Promise((r, j) => { t.once("secureConnect", r); t.once("error", j); }); return t;
}
const A = await loginMain(host, 25001);
const add = await A.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse");
const C = add.ConnectionID; say(`A: session ${A.session}, ConnectionID ${C}`);
// B = media socket (TLS, no login)
const B = await tlsSocket(); let bBuf = Buffer.alloc(0); B.on("data", (d) => { bBuf = Buffer.concat([bBuf, d]); }); B.on("error", () => {});
B.write(f4Frame({ TransactionID: 0, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: A.session, ConnectionID: C, Encrypt: 0 }));
await sleep(800); say(`B ack: ${parseF4(splitTransportFrames(bBuf).frames[0]?.payload ?? Buffer.alloc(0)).FaultCode}`);
// D = a second never-logged-in control socket, while A is still alive
const D = await tlsSocket(); D.on("error", () => {}); const waitD = framedReader(D, (f) => say(`D other cmd=0x${f.header[0].toString(16)}`));
D.write(f4Frame({ TransactionID: 1, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 1, ConnectionID: C, stream: 1, specifictype: 0 }));
const r1 = await waitD(isF4Method("GetParameterNamesResponse"), "D start", 4000).then((f) => parseF4(f.payload)).catch((e) => ({ error: e.message }));
await sleep(2500); const m1 = splitTransportFrames(bBuf).frames.filter((f) => f.cmd === 0xbc).length;
say(`H5a: Monitor.General from un-logged-in socket D (A alive) -> ${JSON.stringify(r1)}; media frames on B: ${m1}`);
// stop via A, then close A and test again from D
await A.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 0, ConnectionID: C, stream: 1, specifictype: 0 }, "GetParameterNamesResponse").catch(() => {});
D.write(proto.rpcFrame(77, A.session, { method: "magicBox.getDeviceType", params: null }));
const r2 = await waitD((f) => f.header[0] === 0xf6, "D rpc", 4000).then((f) => f.payload.toString("latin1").slice(0, 160)).catch((e) => e.message);
say(`H5b: RPC with session S from socket D while A alive -> ${r2}`);
A.tls.destroy(); say("A closed without logout"); await sleep(2000);
D.write(proto.rpcFrame(78, A.session, { method: "magicBox.getDeviceType", params: null }));
const r3 = await waitD((f) => f.header[0] === 0xf6, "D rpc2", 4000).then((f) => f.payload.toString("latin1").slice(0, 160)).catch((e) => e.message);
say(`H5c: RPC with session S from D after A closed -> ${r3}; B still open: ${!B.destroyed}`);
D.write(proto.rpcFrame(79, A.session, { method: "global.logout", params: null })); await sleep(500);
B.destroy(); D.destroy(); say("done");
