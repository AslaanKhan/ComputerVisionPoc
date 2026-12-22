/**
 * Is this text an IP address or network the server will take? The same rules as the server's
 * allow-list matcher (src/policy/cidr.js, kept in step by test/ui-share-cidr.test.js): IPv4 without
 * leading zeros, IPv6 with "::" and a dotted IPv4 tail, an optional /prefix up to 32 or 128. A network
 * written with host bits set (192.168.1.5/24) is refused, as the server refuses it: networkOf says which
 * network was meant (src/policy/cidr.js networkOf, the same rule).
 */

const V4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const PREFIX_RE = /^(0|[1-9]\d{0,2})$/;

/** The most addresses or networks one list may hold (src/tenancy/validate.js MAX_IP_RANGES). */
export const MAX_NETWORKS = 32;

const isV4 = (s) => {
  const m = V4_RE.exec(s);
  return Boolean(m) && m.slice(1).every((part) => Number(part) <= 255);
};

/** The eight IPv6 groups as numbers, or null. A dotted IPv4 tail fills the last two. */
function v6Groups(input) {
  const lastColon = input.lastIndexOf(':');
  const tail = input.slice(lastColon + 1);
  const dotted = tail.includes('.');
  if (dotted && !isV4(tail)) return null;
  const s = dotted ? `${input.slice(0, lastColon + 1)}0:0` : input;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const rest = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest] : head;
  if (groups.length !== 8 || !groups.every((g) => HEX_GROUP_RE.test(g))) return null;
  return groups.map((g) => parseInt(g, 16));
}

/**
 * @param {unknown} text @returns {boolean}
 */
export function isNetwork(text) {
  if (typeof text !== 'string' || text === '') return false;
  const slash = text.indexOf('/');
  const addr = slash === -1 ? text : text.slice(0, slash);
  let bits = 32;
  let mapped = false;
  if (addr.includes(':')) {
    const groups = v6Groups(addr);
    if (!groups) return false;
    // An IPv4-mapped address (::ffff:a.b.c.d) is IPv4 to the server, and so is its prefix.
    mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
    bits = mapped ? 32 : 128;
  } else if (!isV4(addr)) {
    return false;
  }
  if (slash === -1) return true;
  const prefixText = text.slice(slash + 1);
  if (!PREFIX_RE.test(prefixText)) return false;
  const prefix = Number(prefixText) - (mapped ? 96 : 0);
  return prefix >= 0 && prefix <= bits;
}

/** The address as one number and its width in bits (a mapped IPv6 address is IPv4), or null. */
const v4Number = (s) => s.split('.').reduce((acc, part) => (acc << 8n) | BigInt(part), 0n);

function addressOf(addr) {
  if (!addr.includes(':')) return isV4(addr) ? { n: v4Number(addr), bits: 32, mapped: false } : null;
  const groups = v6Groups(addr);
  if (!groups) return null;
  // v6Groups reads a dotted IPv4 tail as two zero groups: its value is added back here.
  const tail = addr.slice(addr.lastIndexOf(':') + 1);
  const n = groups.reduce((acc, g) => (acc << 16n) | BigInt(g), 0n) | (tail.includes('.') ? v4Number(tail) : 0n);
  const mapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  return mapped ? { n: n & 0xffffffffn, bits: 32, mapped } : { n, bits: 128, mapped };
}

function addressText(n, bits) {
  if (bits === 32) return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 0xffn)).join('.');
  const groups = [112n, 96n, 80n, 64n, 48n, 32n, 16n, 0n].map((s) => ((n >> s) & 0xffffn).toString(16));
  return groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
}

/**
 * A network written with host bits set (192.168.1.5/24) as the network meant ("192.168.1.0/24"); null
 * for a single address, a network without them, or text that is not one.
 * @param {unknown} text @returns {string|null}
 */
export function networkOf(text) {
  if (!isNetwork(text) || !text.includes('/')) return null;
  const slash = text.indexOf('/');
  const ip = addressOf(text.slice(0, slash));
  const prefix = Number(text.slice(slash + 1)) - (ip.mapped ? 96 : 0);
  const shift = BigInt(ip.bits - prefix);
  const net = (ip.n >> shift) << shift;
  if (net === ip.n) return null;
  return `${ip.mapped ? '::ffff:' : ''}${addressText(net, ip.bits)}${text.slice(slash)}`;
}
