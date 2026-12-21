// Read-only: print the DVRIP.RegisterServer config and any product-definition keys about
// registration, to see whether several Auto Connect servers are supported. One login, no writes.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_readconfig.mjs [host]
import { loginMain, say, proto } from "./cpplus_lab.mjs";
import { maskText } from "./mitm/frames.mjs";

const host = process.argv[2] || "192.168.1.5";
const main = await loginMain(host, 25001);
let id = 500;
const rpc = async (method, params) => {
  const myId = ++id;
  main.tls.write(proto.rpcFrame(myId, main.session, { method, params }));
  const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${myId}`), method);
  return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, ""));
};
try {
  const dvrip = await rpc("configManager.getConfig", { name: "DVRIP" });
  say(`DVRIP.RegisterServer = ${maskText(JSON.stringify(dvrip.params?.table?.RegisterServer ?? dvrip))}`);
  const def = await rpc("magicBox.getProductDefinition", { name: null });
  const keys = Object.entries(def.params?.definition ?? {}).filter(([k]) => /regist|autoreg|connect|server|stream|preview/i.test(k));
  say(`product definition (registration/stream keys): ${maskText(JSON.stringify(Object.fromEntries(keys)))}`);
  const caps = await rpc("system.listService", null).catch((e) => ({ error: e.message }));
  say(`services: ${JSON.stringify(caps.params?.service ?? caps).slice(0, 3000)}`);
} finally {
  await main.logout();
  say("logout sent");
}
