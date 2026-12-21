// Read-only getters on services that might carry media over the registered link. No writes.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_getters.mjs host
import { loginMain, say, proto } from "./cpplus_lab.mjs";
import { maskText } from "./mitm/frames.mjs";
const host = process.argv[2] || "192.168.1.5";
const main = await loginMain(host, 25001);
let id = 800;
const rpc = async (method, params, extra = {}) => {
  const myId = ++id;
  main.tls.write(proto.rpcFrame(myId, main.session, { method, params, ...extra }));
  const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${myId}`), method);
  return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, ""));
};
const calls = [
  ["DevRegServer.getList", null],
  ["MediaTokenManager.getCaps", null],
  ["VirtualHostProxy.getHttpProxyInfo", null],
  ["VirtualHostProxy.getHttpProxyPort", null],
  ["snapManager.getCaps", null],
  ["MediaEncrypt.getCaps", null],
  ["configManager.getConfig", { name: "RTSP" }],
];
try {
  for (const [m, p] of calls) {
    const r = await rpc(m, p).catch((e) => ({ error: e.message }));
    say(`${m}: ${maskText(JSON.stringify(r)).slice(0, 1500)}`);
  }
} finally { await main.logout(); say("logout sent"); }
