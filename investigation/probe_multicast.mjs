// LAN, one login, no setting change: does ConnectProtocol 2 (multicast) start media without a
// sub-connection? Joins the device's configured group and counts packets.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_multicast.mjs [host] [myIp]
import dgram from "node:dgram";
import { loginMain, say } from "./cpplus_lab.mjs";
const [host = "192.168.1.5", myIp = "192.168.1.35"] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const main = await loginMain(host, 25001);
try {
  const add = await main.ask({ Method: "AddObject", ParameterName: "Dahua.Device.Network.ControlConnection.Passive", ConnectProtocol: 2 }, "AddObjectResponse");
  say(`AddObject CP2: ${JSON.stringify(add)}`);
  const sock = dgram.createSocket({ type: "udp4", reuseAddr: true });
  let pkts = 0; let bytes = 0; let first = null;
  sock.on("message", (m, r) => { pkts++; bytes += m.length; if (!first) first = `${r.address}:${r.port} ${m.subarray(0, 48).toString("hex")}`; });
  await new Promise((r) => sock.bind(Number(add.Port), r));
  try { sock.addMembership(add.IP, myIp); say(`joined ${add.IP}:${add.Port} on ${myIp}`); } catch (e) { say(`join failed ${e.message}`); }
  for (const extra of [{}, { stream: 1 }]) {
    const st = await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 1, ConnectionID: add.ConnectionID, stream: 1, specifictype: 0, ...extra }, "GetParameterNamesResponse");
    say(`Monitor start -> ${st.FaultCode}`);
    if (st.FaultCode === "OK") break;
  }
  await sleep(5000);
  say(`multicast: ${pkts} packets, ${bytes}B, first=${first}`);
  await main.ask({ Method: "GetParameterNames", ParameterName: "Dahua.Device.Network.Monitor.General", channel: 0, state: 0, ConnectionID: add.ConnectionID, stream: 1, specifictype: 0 }, "GetParameterNamesResponse").catch(() => {});
  sock.close();
} finally { await main.logout(); say("logout sent"); }
