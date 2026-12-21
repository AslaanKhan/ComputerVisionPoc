// APPROVED (E-V2) change of the recorder's Auto Connect servers, through our LAN session.
// Touches only DVRIP.RegisterServer.Servers; every other DVRIP field is sent back as read.
//   node ac_setconfig.mjs backup                 -> read + save backup JSON (no change)
//   node ac_setconfig.mjs add <ip> <port>        -> backup, then append a server entry
//   node ac_setconfig.mjs replace <ip> <port>    -> backup, then make this the ONLY server (fallback:
//                                                  this firmware keeps only one server entry)
//   node ac_setconfig.mjs restore <backup.json>  -> put RegisterServer back exactly as in the backup
// Credentials via CPPLUS_USER / CPPLUS_PASS only.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loginMain, say, proto } from "./cpplus_lab.mjs";
import { maskText } from "./mitm/frames.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.CPPLUS_HOST || "192.168.1.5";
const [mode, a1, a2] = process.argv.slice(2);
if (!["backup", "add", "replace", "restore"].includes(mode)) { say("usage: backup | add <ip> <port> | restore <file>"); process.exit(2); }

const main = await loginMain(HOST, 25001);
let id = 300;
const rpc = async (method, params) => {
  const myId = ++id;
  main.tls.write(proto.rpcFrame(myId, main.session, { method, params }));
  const f = await main.wait((fr) => fr.header[0] === 0xf6 && fr.payload.toString("latin1").includes(`"id":${myId}`), method);
  return JSON.parse(f.payload.toString("latin1").replace(/\0+$/, ""));
};

try {
  const cur = await rpc("configManager.getConfig", { name: "DVRIP" });
  if (!cur.result) throw new Error(`getConfig failed: ${JSON.stringify(cur.error)}`);
  const table = cur.params.table;
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backupFile = path.join(HERE, `backup-RegisterServer-${stamp}.json`);
  fs.writeFileSync(backupFile, maskText(JSON.stringify({ takenAt: new Date().toISOString(), host: HOST, name: "DVRIP", RegisterServer: table.RegisterServer, fullDVRIP: table }, null, 2)));
  say(`backup written: ${backupFile}`);
  say(`before: RegisterServer=${JSON.stringify(table.RegisterServer)}`);
  if (mode === "backup") process.exitCode = 0;
  else {
    let nextRs;
    if (mode === "add") {
      const entry = { Address: a1, Port: Number(a2) };
      if (!entry.Address || !entry.Port) throw new Error("add needs <ip> <port>");
      const servers = table.RegisterServer.Servers ?? [];
      if (servers.some((s) => s.Address === entry.Address && s.Port === entry.Port)) { say("entry already present; no change"); }
      else nextRs = { ...table.RegisterServer, Servers: [...servers, entry] };
    } else if (mode === "replace") {
      const entry = { Address: a1, Port: Number(a2) };
      if (!entry.Address || !entry.Port) throw new Error("replace needs <ip> <port>");
      nextRs = { ...table.RegisterServer, Servers: [entry] };
    } else {
      const saved = JSON.parse(fs.readFileSync(a1, "utf8"));
      nextRs = saved.RegisterServer;
    }
    if (nextRs) {
      const res = await rpc("configManager.setConfig", { name: "DVRIP", table: { ...table, RegisterServer: nextRs }, options: [] });
      say(`setConfig -> ${JSON.stringify(res.result)} ${res.error ? JSON.stringify(res.error) : ""} ${res.params ? JSON.stringify(res.params) : ""}`);
      const after = await rpc("configManager.getConfig", { name: "DVRIP" });
      say(`after: RegisterServer=${JSON.stringify(after.params?.table?.RegisterServer)}`);
      const otherKeysSame = Object.keys(table).filter((k) => k !== "RegisterServer").every((k) => JSON.stringify(table[k]) === JSON.stringify(after.params?.table?.[k]));
      say(`all other DVRIP fields unchanged: ${otherKeysSame}`);
    }
  }
} finally {
  await main.logout();
  say("logout sent");
}
