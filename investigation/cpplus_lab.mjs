// Shared helpers for the live-video probes (investigation only; not app code).
// Credentials come only from env vars (CPPLUS_USER / CPPLUS_PASS) and are never printed.
import net from "node:net";
import tls from "node:tls";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const proto = await import(pathToFileURL(path.join(HERE, "..", "nvr-viewer", "src", "cpplus", "protocol.js")).href);
export const STEP_TIMEOUT_MS = 8_000;
export const say = (s) => process.stdout.write(`[${new Date().toISOString()}] ${s}\n`);

/** "f4" text frame: 32-byte header (cmd 0xf4, len@4) + "Key:Value\r\n" lines + blank line. */
export function f4Frame(fields) {
  const body = Buffer.from(Object.entries(fields).map(([k, v]) => `${k}:${v}\r\n`).join("") + "\r\n", "latin1");
  const h = Buffer.alloc(32); h[0] = 0xf4; h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}
export const parseF4 = (payload) => Object.fromEntries(payload.toString("latin1").split(/\r?\n/)
  .filter((l) => l.includes(":")).map((l) => [l.slice(0, l.indexOf(":")), l.slice(l.indexOf(":") + 1)]));
export const keepAliveFrame = () => { const h = Buffer.alloc(32); h[0] = 0xa1; return h; };

/** Frame reader: returns wait(match, what) resolving with the next matching frame. */
export function framedReader(stream, onOther) {
  let rx = Buffer.alloc(0);
  const waiters = [];
  stream.on("data", (chunk) => {
    rx = Buffer.concat([rx, chunk]);
    const { frames, rest } = proto.readFrames(rx);
    rx = Buffer.from(rest);
    for (const f of frames) {
      const i = waiters.findIndex((w) => w.match(f));
      if (i >= 0) { const [w] = waiters.splice(i, 1); clearTimeout(w.timer); w.resolve(f); } else onOther?.(f);
    }
  });
  return (match, what, ms = STEP_TIMEOUT_MS) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout waiting for ${what}`)), ms);
    waiters.push({ match, resolve, timer });
  });
}
export const isF4Method = (method) => (f) => f.header[0] === 0xf4 && parseF4(f.payload).Method === method;

/** Direct main session: preamble + TLS + ONE login attempt. Exits the process on auth failure. */
export async function loginMain(host, port, onOther) {
  const user = process.env.CPPLUS_USER;
  const pass = process.env.CPPLUS_PASS;
  if (!user || !pass) throw new Error("set CPPLUS_USER and CPPLUS_PASS");
  const sock = net.connect(port, host);
  await new Promise((res, rej) => { sock.once("connect", res); sock.once("error", rej); });
  sock.write(proto.PREAMBLE);
  let pre = Buffer.alloc(0);
  await new Promise((res) => { const on = (d) => { pre = Buffer.concat([pre, d]); if (proto.preTlsConsumed(pre)) { sock.removeListener("data", on); res(); } }; sock.on("data", on); });
  sock.pause();
  const t = tls.connect({ socket: sock, rejectUnauthorized: false, minVersion: "TLSv1.2", maxVersion: "TLSv1.2" });
  await new Promise((res, rej) => { t.once("secureConnect", res); t.once("error", rej); });
  const wait = framedReader(t, onOther);
  t.write(proto.realmRequest());
  const realm = proto.parseRealm((await wait(() => true, "realm")).payload);
  if (!realm) throw new Error("no realm in reply");
  t.write(proto.loginRequest(user, proto.loginHash(user, pass, realm.realm, realm.random)));
  const reply = await wait(() => true, "login reply");
  const triesLeft = reply.header[29]; // remaining tries before lockout (byte 29 of the login reply)
  if (!proto.isLoginOk(reply.header)) {
    say(`LOGIN FAILED code=${reply.header.subarray(8, 10).toString("hex")} triesLeft=${triesLeft}; not retrying`);
    t.destroy();
    process.exit(1);
  }
  const session = proto.sessionFromLogin(reply.header);
  say(`login OK session=${session} triesLeft=${triesLeft}`);
  let txId = 100;
  const ask = async (fields, responseMethod, ms) => {
    t.write(f4Frame({ TransactionID: ++txId, ...fields }));
    return parseF4((await wait(isF4Method(responseMethod), responseMethod, ms)).payload);
  };
  const logout = async () => {
    const id = 9000;
    t.write(proto.rpcFrame(id, session, { method: "global.logout", params: null }));
    await wait((f) => f.header[0] === 0xf6 && f.payload.toString("latin1").includes(`"id":${id}`), "logout", 3000).catch(() => {});
    t.end(); t.destroy();
  };
  return { tls: t, session, wait, ask, logout };
}
