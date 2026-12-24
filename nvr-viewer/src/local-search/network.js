// Which addresses a search looks at, and the small network questions it asks. Nothing here signs in.
import dgram from 'node:dgram';
import { isPrivateIpv4, lanInterfaces } from '../web/phone-links.js';

const GROUP = '239.255.255.250';
const ASK_AGAIN_MS = 700;
const HOST_BITS_MAX = 8;
/** Other networks a person may name at once. */
export const MAX_RANGES = 4;
const RANGE_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?:\.(?:x|\*|\d{1,3})(?:\/24)?)?$/i;

const toNumber = (ip) => ip.split('.').reduce((n, part) => n * 256 + Number(part), 0);
const toText = (n) => [24, 16, 8, 0].map((shift) => Math.floor(n / 2 ** shift) % 256).join('.');

/**
 * This PC's own networks, each no wider than the 254 addresses around it.
 * @param {ReturnType<typeof import('node:os').networkInterfaces>} interfaces
 * @returns {{ address: string, from: string, to: string, hosts: string[] }[]}
 */
export function networksOf(interfaces) {
  return lanInterfaces(interfaces).map(({ address, cidr }) => {
    const bits = Math.min(HOST_BITS_MAX, 32 - Number(String(cidr).split('/')[1] ?? 24));
    const size = 2 ** bits;
    const base = Math.floor(toNumber(address) / size) * size;
    const hosts = Array.from({ length: Math.max(0, size - 2) }, (_, i) => toText(base + 1 + i));
    return Object.freeze({ address, from: hosts[0] ?? address, to: hosts.at(-1) ?? address, hosts: hosts.filter((h) => h !== address) });
  });
}

/**
 * Networks a person named, such as "192.168.3.x": in an office the recorders are often on one of their own,
 * which this PC reaches but is not on. Only private addresses. `address` is null: this PC is not on it.
 * @param {unknown} ranges  "192.168.3.x", "192.168.3.0/24", "192.168.3" or any address in it
 * @returns {{ ranges: object[], bad: string[] }}
 */
export function namedNetworks(ranges) {
  const named = [...new Set((Array.isArray(ranges) ? ranges : []).map((r) => String(r).trim()).filter(Boolean))];
  const read = named.map((text) => {
    const m = RANGE_RE.exec(text);
    const start = m && `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}`;
    if (!m || !isPrivateIpv4(`${start}.0`)) return { bad: text.slice(0, 40) };
    const hosts = Array.from({ length: 254 }, (_, i) => `${start}.${i + 1}`);
    return Object.freeze({ address: null, from: hosts[0], to: hosts.at(-1), hosts });
  });
  return { ranges: [...new Map(read.filter((r) => !r.bad).map((r) => [r.from, r])).values()], bad: read.filter((r) => r.bad).map((r) => r.bad) };
}

/**
 * Asks everyone on one network at once and collects the answers. Never rejects.
 * @param {{ address: string, port: number, question: () => Buffer, read: (message: Buffer) => object|null, waitMs: number }} opts
 * @returns {Promise<Map<string, object>>} by the address that answered
 */
export function askEveryone({ address, port, question, read, waitMs }) {
  return new Promise((resolve) => {
    const found = new Map();
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    let again = null;
    let end = null;
    const finish = () => { clearTimeout(again); clearTimeout(end); try { socket.close(); } catch { /* closed already */ } resolve(found); };
    socket.on('error', finish);
    socket.on('message', (message, { address: from }) => { const got = from === address ? null : read(message); if (got) found.set(from, got); });
    socket.bind(0, address, () => {
      try { socket.setMulticastInterface(address); } catch { finish(); return; }
      const ask = () => socket.send(question(), port, GROUP, () => undefined);
      ask();
      again = setTimeout(ask, ASK_AGAIN_MS); // one lost packet must not hide a recorder
      end = setTimeout(finish, waitMs);
    });
  });
}
