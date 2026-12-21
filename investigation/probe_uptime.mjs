// Read-only: device uptime and the current RegisterServer value. One login.
import { loginMain, say, proto } from "./cpplus_lab.mjs";
const main = await loginMain(process.argv[2] || "192.168.1.5", 25001);
let id = 900;
const rpc = async (method, params) => { const my = ++id; main.tls.write(proto.rpcFrame(my, main.session, { method, params })); const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${my}`), method); return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, "")); };
try {
  say(`uptime: ${JSON.stringify((await rpc("magicBox.getUpTime", null)).params)}`);
  say(`RegisterServer: ${JSON.stringify((await rpc("configManager.getConfig", { name: "DVRIP" })).params?.table?.RegisterServer)}`);
  say(`time: ${JSON.stringify((await rpc("global.getCurrentTime", null)).params)}`);
} finally { await main.logout(); say("logout sent"); }
