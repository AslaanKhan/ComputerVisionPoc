// Read-only: list methods of selected services (X.listMethod). One login, no writes.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_listmethods.mjs host svc1 svc2 ...
import { loginMain, say, proto } from "./cpplus_lab.mjs";
const [host, ...services] = process.argv.slice(2);
const main = await loginMain(host, 25001);
let id = 700;
const rpc = async (method, params) => {
  const myId = ++id;
  main.tls.write(proto.rpcFrame(myId, main.session, { method, params }));
  const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${myId}`), method);
  return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, ""));
};
try {
  const all = await rpc("system.listService", null);
  say(`services(${all.params?.service?.length}): tail ${JSON.stringify(all.params?.service?.slice(150))}`);
  for (const s of services) {
    const r = await rpc(`${s}.listMethod`, null).catch((e) => ({ error: e.message }));
    say(`${s}: ${JSON.stringify(r.params?.method ?? r.error ?? r)}`);
  }
} finally { await main.logout(); say("logout sent"); }
