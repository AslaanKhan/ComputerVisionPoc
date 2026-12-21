// Read-only: the recorder's own system log for a time window (local time). One login.
// Usage: node probe_log.mjs host "YYYY-MM-DD HH:MM:SS" "YYYY-MM-DD HH:MM:SS"
import { loginMain, say, proto } from "./cpplus_lab.mjs";
import { maskText } from "./mitm/frames.mjs";
const [host, from, to] = process.argv.slice(2);
const main = await loginMain(host, 25001);
let id = 950;
const rpc = async (method, params, extra = {}) => { const my = ++id; main.tls.write(proto.rpcFrame(my, main.session, { method, params, ...extra })); const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${my}`), method); return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, "")); };
try {
  const inst = await rpc("log.factory.instance", null);
  const obj = inst.result;
  const st = await rpc("log.startFind", { condition: { StartTime: from, EndTime: to, Translate: true, Order: "Ascent" } }, { object: obj });
  say(`startFind: ${JSON.stringify(st).slice(0, 200)}`);
  const token = st.params?.token;
  const r = await rpc("log.doFind", { token, count: 100 }, { object: obj });
  for (const it of r.params?.items ?? []) say(`${it.Time} ${it.Type} ${it.User ?? ""} ${maskText(JSON.stringify(it.Detail ?? "")).slice(0, 200)}`);
  say(`items: ${r.params?.found ?? (r.params?.items ?? []).length}`);
  await rpc("log.stopFind", { token }, { object: obj }).catch(() => {});
} finally { await main.logout(); say("logout sent"); }
