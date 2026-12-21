// Can the media sub-connection itself run inside the ae preamble + TLS (as the main one does)?
// One login; sub stream of channel 0 for 4 s over a TLS sub-connection. No writes.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_tls_sub.mjs [host]
import net from "node:net";
import tls from "node:tls";
import { loginMain, f4Frame, parseF4, say, proto } from "./cpplus_lab.mjs";
import { splitTransportFrames, createAvDemuxer } from "./cpav.mjs";
const host = process.argv[2] || "192.168.1.5";
const main = await loginMain(host, 25001);
try {
  const add = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0 }, "AddObjectResponse");
  const sock = net.connect(25001, host);
  await new Promise((r, j) => { sock.once("connect", r); sock.once("error", j); });
  sock.write(proto.PREAMBLE);
  let pre = Buffer.alloc(0);
  await new Promise((r) => { const on = (d) => { pre = Buffer.concat([pre, d]); if (proto.preTlsConsumed(pre)) { sock.removeListener("data", on); r(); } }; sock.on("data", on); });
  sock.pause();
  const sub = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  await new Promise((r, j) => { sub.once("secureConnect", r); sub.once("error", j); });
  say("sub: preamble + TLS up");
  let buf = Buffer.alloc(0);
  sub.on("data", (d) => { buf = Buffer.concat([buf, d]); });
  sub.on("error", (e) => say(`sub error ${e.message}`));
  sub.write(f4Frame({ TransactionID: 0, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: main.session, ConnectionID: add.ConnectionID, Encrypt: 0 }));
  await new Promise((r) => setTimeout(r, 1500));
  const first = splitTransportFrames(buf).frames[0];
  say(`sub reply: ${first ? JSON.stringify(parseF4(first.payload)) : `none (${buf.length}B)`}`);
  const start = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 1, ConnectionID: add.ConnectionID, stream: 1, specifictype: 0 }, "GetParameterNamesResponse");
  say(`start -> ${start.FaultCode}`);
  await new Promise((r) => setTimeout(r, 4000));
  const { frames } = splitTransportFrames(buf);
  const d = createAvDemuxer();
  const av = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => d.push(f.payload));
  say(`TLS sub-connection media: ${buf.length}B, ${av.length} AV packets, ext=${JSON.stringify(av.find((p) => p.type === 0xfd)?.ext ?? null)}`);
  const stop = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 0, ConnectionID: add.ConnectionID, stream: 1, specifictype: 0 }, "GetParameterNamesResponse");
  say(`stop -> ${stop.FaultCode}`);
  sub.destroy();
} finally { await main.logout(); say("logout sent"); }
