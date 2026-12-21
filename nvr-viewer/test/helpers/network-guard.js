// Loaded before every test file (see the "test" script in package.json). Tests must never reach a
// real recorder: on 2026-12-21 a run auto-detected 127.0.0.1:25001 while a capture relay listened
// there, and four logins with a dummy password nearly locked the real CP Plus admin account.
// Connections to the ports recorders use are refused here, as if nothing listened, whatever the
// host. Mock servers in the tests use random ports, so they are unaffected.
import net from 'node:net';

/** Recorder and camera ports: CP Plus/Dahua SDK, RTSP, Hikvision SDK, ISUP, Auto Connect. */
export const BLOCKED_PORTS = Object.freeze(new Set([25001, 37777, 554, 8000, 7660, 7661, 7662, 7000]));

/** The port a net.Socket#connect call targets, for its (options) and (port, host) forms. */
export function targetPort(args) {
  // net.connect() passes its already-normalised arguments on as one array: [options, callback].
  const [first] = Array.isArray(args[0]) ? args[0] : args;
  if (first && typeof first === 'object') return Number(first.port);
  if (typeof first === 'number' || (typeof first === 'string' && /^\d+$/.test(first))) return Number(first);
  return NaN; // a pipe path
}

const realConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function guardedConnect(...args) {
  const port = targetPort(args);
  if (!BLOCKED_PORTS.has(port)) return realConnect.apply(this, args);
  const err = Object.assign(new Error(`connect ECONNREFUSED (port ${port} is blocked in tests: never reach a real recorder)`), {
    code: 'ECONNREFUSED', errno: -4078, syscall: 'connect', port,
  });
  process.nextTick(() => this.destroy(err));
  return this;
};
