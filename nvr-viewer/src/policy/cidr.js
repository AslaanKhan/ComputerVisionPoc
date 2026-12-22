// IP allow lists for grants, guest links and orgs (spec §8.2): is a client address inside any of a list
// of CIDR ranges? IPv4 and IPv6, with IPv4-mapped IPv6 addresses (::ffff:a.b.c.d) treated as IPv4. Pure;
// anything that does not parse never matches.

/** @typedef {{ v: 4|6, n: bigint }} ParsedIp */

const V4_RE = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
const HEX_GROUP_RE = /^[0-9a-f]{1,4}$/i;
const PREFIX_RE = /^(0|[1-9]\d{0,2})$/;
const MAPPED_PREFIX = 0xffffn;

function parseV4(s) {
  const m = V4_RE.exec(s);
  if (!m) return null;
  let n = 0n;
  for (const part of m.slice(1)) {
    const octet = Number(part);
    if (octet > 255) return null;
    n = (n << 8n) | BigInt(octet);
  }
  return n;
}

function v4TailToHex(s) {
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (!tail.includes('.')) return s;
  const v4 = parseV4(tail);
  if (v4 === null) return null;
  return `${s.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
}

function parseV6(input) {
  const s = v4TailToHex(input);
  if (s === null) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] === '' ? [] : halves[0].split(':');
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : [];
  if (halves.length === 2 && head.length + tail.length > 7) return null;
  const groups = halves.length === 2 ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
  if (groups.length !== 8) return null;
  let n = 0n;
  for (const g of groups) {
    if (!HEX_GROUP_RE.test(g)) return null;
    n = (n << 16n) | BigInt(parseInt(g, 16));
  }
  return n;
}

/**
 * @param {unknown} s
 * @returns {ParsedIp | null}
 */
export function parseIp(s) {
  if (typeof s !== 'string' || s === '') return null;
  if (!s.includes(':')) {
    const n = parseV4(s);
    return n === null ? null : { v: 4, n };
  }
  const n = parseV6(s);
  if (n === null) return null;
  return n >> 32n === MAPPED_PREFIX ? { v: 4, n: n & 0xffffffffn } : { v: 6, n };
}

function parseCidr(s) {
  if (typeof s !== 'string') return null;
  const slash = s.indexOf('/');
  const ip = parseIp(slash === -1 ? s : s.slice(0, slash));
  if (!ip) return null;
  const bits = ip.v === 4 ? 32 : 128;
  if (slash === -1) return { ...ip, prefix: bits };
  const prefixText = s.slice(slash + 1);
  if (!PREFIX_RE.test(prefixText)) return null;
  let prefix = Number(prefixText);
  // A mapped range (::ffff:a.b.c.d/120) was parsed as IPv4: shift its prefix to IPv4 bits.
  if (ip.v === 4 && s.slice(0, slash).includes(':')) prefix -= 96;
  if (prefix < 0 || prefix > bits) return null;
  return { ...ip, prefix };
}

/**
 * Is `ip` inside any range of `list`? An empty list, an unreadable address or range never matches.
 * @param {unknown} ip
 * @param {readonly string[]} list
 * @returns {boolean}
 */
export function ipInList(ip, list) {
  const addr = parseIp(ip);
  if (!addr) return false;
  const bits = addr.v === 4 ? 32n : 128n;
  return list.some((entry) => {
    const range = parseCidr(entry);
    if (!range || range.v !== addr.v) return false;
    const shift = bits - BigInt(range.prefix);
    return addr.n >> shift === range.n >> shift;
  });
}

/** An address as text: dotted IPv4, or eight hex groups with the first run of zero groups as "::". */
function ipText(v, n) {
  if (v === 4) return [24n, 16n, 8n, 0n].map((s) => String((n >> s) & 0xffn)).join('.');
  const groups = [112n, 96n, 80n, 64n, 48n, 32n, 16n, 0n].map((s) => ((n >> s) & 0xffffn).toString(16));
  return groups.join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
}

/**
 * A range written with host bits set (192.168.1.5/24) as its network address ("192.168.1.0/24"); null for
 * a range without them, a single address, or text that is no range. The database's cidr type refuses
 * such a range, so the services say which network was meant (public/js/share/cidr.js does the same).
 * @param {unknown} entry @returns {string|null}
 */
export function networkOf(entry) {
  const range = parseCidr(entry);
  if (!range) return null;
  const shift = BigInt((range.v === 4 ? 32 : 128) - range.prefix);
  const net = (range.n >> shift) << shift;
  if (net === range.n) return null;
  const slash = entry.indexOf('/');
  const mapped = range.v === 4 && entry.slice(0, slash).includes(':');
  return `${mapped ? '::ffff:' : ''}${ipText(range.v, net)}${entry.slice(slash)}`;
}
