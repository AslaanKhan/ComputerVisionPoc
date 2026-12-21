// Probe: can the NVR be asked to DIAL OUT a media sub-connection (what Auto Connect needs)?
// One login on the LAN. For each candidate AddObject variant carrying our IP/port, listen for an
// inbound connection from the NVR, log its first bytes, and if one arrives try to start live
// video on it. No settings are changed; AddObject is the same call KVMS makes for every live view.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_active.mjs <nvrHost> <myLanIp> [listenPort]
import net from "node:net";
import { loginMain, keepAliveFrame, f4Frame, parseF4, say } from "./cpplus_lab.mjs";
import { splitTransportFrames, createAvDemuxer } from "./cpav.mjs";

const [host = "192.168.1.5", myIp = "192.168.1.35", portArg = "7010"] = process.argv.slice(2);
const LISTEN_PORT = Number(portArg);
const DIAL_WAIT_MS = 5000;
const MEDIA_WAIT_MS = 4000;

const CANDIDATES = [
  { ParameterName: "Dahua.Device.Network.ControlConnection.Active", ConnectProtocol: 0, IP: myIp, Port: LISTEN_PORT },
  { ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 0, IP: myIp, Port: LISTEN_PORT },
  { ParameterName: "Dahua.Device.Network.ControlConnection.Initiative", ConnectProtocol: 0, IP: myIp, Port: LISTEN_PORT },
  { ParameterName: "Dahua.Device.Network.ControlConnection.Positive", ConnectProtocol: 0, IP: myIp, Port: LISTEN_PORT },
];

const inbound = [];
const server = net.createServer((s) => {
  const rec = { sock: s, at: Date.now(), bytes: Buffer.alloc(0) };
  inbound.push(rec);
  say(`INBOUND connection from ${s.remoteAddress}:${s.remotePort}`);
  s.on("data", (d) => { rec.bytes = Buffer.concat([rec.bytes, d]); });
  s.on("error", () => {});
});
await new Promise((r) => server.listen(LISTEN_PORT, "0.0.0.0", r));
say(`listening on :${LISTEN_PORT}`);

const main = await loginMain(host, 25001, (f) => { if (f.header[0] !== 0xb1) say(`main other cmd=0x${f.header[0].toString(16)} ${f.payload.subarray(0, 160).toString("latin1").replace(/\s+/g, " ")}`); });
const keep = setInterval(() => main.tls.write(keepAliveFrame()), 10_000);

try {
  for (const cand of CANDIDATES) {
    const before = inbound.length;
    let res;
    try { res = await main.ask({ Method: "AddObject", ...cand }, "AddObjectResponse", 4000); }
    catch (e) { say(`${cand.ParameterName}: ${e.message}`); continue; }
    say(`${cand.ParameterName} -> ${JSON.stringify(res)}`);
    await new Promise((r) => setTimeout(r, DIAL_WAIT_MS));
    const fresh = inbound.slice(before);
    say(`${cand.ParameterName}: ${fresh.length} inbound connection(s) within ${DIAL_WAIT_MS} ms`);
    for (const rec of fresh) say(`   first bytes (${rec.bytes.length}B): ${rec.bytes.subarray(0, 96).toString("hex")} | ${rec.bytes.subarray(0, 240).toString("latin1").replace(/[^\x20-\x7e]/g, ".")}`);
    if (fresh.length && res.ConnectionID) await tryMediaOn(fresh[0], res.ConnectionID);
  }
} finally {
  clearInterval(keep);
  await main.logout();
  say("logout sent");
  inbound.forEach((r) => r.sock.destroy());
  server.close();
}

async function tryMediaOn(rec, connId) {
  // If the NVR stayed silent, identify the connection the way KVMS does on a Passive sub-connection.
  if (!rec.bytes.length) {
    rec.sock.write(f4Frame({ TransactionID: 0, Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.ControlConnection.AckSubChannel", SessionID: main.session, ConnectionID: connId, Encrypt: 0 }));
    await new Promise((r) => setTimeout(r, 1500));
    say(`   after our AckSubChannel: ${rec.bytes.length}B ${rec.bytes.subarray(32, 240).toString("latin1").replace(/[^\x20-\x7e]/g, ".")}`);
  }
  const start = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 1, ConnectionID: connId, stream: 1, specifictype: 0 }, "GetParameterNamesResponse").catch((e) => ({ error: e.message }));
  say(`   Monitor.General start on dialed-out conn -> ${JSON.stringify(start)}`);
  const mark = rec.bytes.length;
  await new Promise((r) => setTimeout(r, MEDIA_WAIT_MS));
  const media = rec.bytes.subarray(mark);
  const { frames } = splitTransportFrames(rec.bytes);
  const pkts = createAvDemuxer();
  const av = frames.filter((f) => f.cmd === 0xbc).flatMap((f) => pkts.push(f.payload));
  say(`   media on dialed-out conn: ${media.length}B, ${av.length} AV packets (${av[0]?.magic ?? "-"}) ext=${JSON.stringify(av.find((p) => p.type === 0xfd)?.ext ?? null)}`);
  const stop = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 0, ConnectionID: connId, stream: 1, specifictype: 0 }, "GetParameterNamesResponse").catch((e) => ({ error: e.message }));
  say(`   stop -> ${JSON.stringify(stop)}`);
}
