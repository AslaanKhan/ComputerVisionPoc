// Read-only: ask the F4 text protocol to list parameter names under some prefixes
// (TR-069-style GetParameterNames), looking for the device-initiated connection object.
// Usage: CPPLUS_USER=... CPPLUS_PASS=... node probe_f4names.mjs [host]
import { loginMain, say, parseF4, f4Frame } from "./cpplus_lab.mjs";
const host = process.argv[2] || "192.168.1.5";
const main = await loginMain(host, 25001, (f) => { if (f.header[0] === 0xf4) say(`other f4: ${f.payload.toString("latin1").replace(/\r\n/g, " | ").slice(0, 600)}`); });
const prefixes = ["Dahua.Device.Network.ControlConnection.", "Dahua.Device.Network.ControlConnection", "Dahua.Device.Network.", "Dahua.Device.", "Dahua."];
let tx = 200;
try {
  for (const p of prefixes) {
    for (const extra of [{}, { NextLevel: "true" }]) {
      main.tls.write(f4Frame({ TransactionID: ++tx, Method: "GetParameterNames", ParameterName: p, ...extra }));
      const r = await main.wait((f) => f.header[0] === 0xf4 && parseF4(f.payload).TransactionID === String(tx), p, 4000).catch(() => null);
      say(`${p} ${JSON.stringify(extra)} -> ${r ? r.payload.toString("latin1").replace(/\r\n/g, " | ").slice(0, 800) : "no reply"}`);
    }
  }
} finally { await main.logout(); say("logout sent"); }
