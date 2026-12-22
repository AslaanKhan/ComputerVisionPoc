// Which recorder addresses the server may connect to. A recorder address is typed by the admin,
// but the server then connects to it (Test connection, Live, health checks), so an address that
// points back into the server itself would turn the app into a probe of its own machine:
//   - loopback (127.0.0.0/8, ::1, localhost): this container's own services (go2rtc, relays);
//   - link-local (169.254.0.0/16, fe80::/10), including the cloud metadata service 169.254.169.254;
//   - "this host" (0.0.0.0/8, ::) and the platform's own container names.
// LAN ranges (10/8, 172.16/12, 192.168/16, fc00::/7) stay allowed: recorders live there.
// Loopback is still allowed while the server itself only listens on this computer (local use
// with scripts/mock-nvr.js), unless NVR_APP_ALLOW_LOCAL_RECORDERS says otherwise.
// NVR_APP_BLOCK_PRIVATE_TARGETS=1 (off by default) also refuses private networks (10/8, 172.16/12,
// 192.168/16, 100.64/10, fc00::/7) after DNS resolution, for every org but the platform org: on a shared
// server, one customer must not reach the server's own network. Recorders that dial in have no address.
import { BlockList, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { CONFIG } from './config.js';

/** The platform's own container names (deploy/nvr-platform/compose.yaml). */
const SERVICE_NAMES = new Set(['nvr-viewer', 'isup-gateway', 'caddy', 'nvr-caddy']);
/** Cloud metadata host names (the address itself is caught as link-local). */
const METADATA_NAMES = new Set(['metadata', 'metadata.google.internal', 'instance-data', 'instance-data.ec2.internal']);
/** IPv4 written in a form other than four plain numbers ("2130706433", "127.1", "0x7f.0.0.1", "0177.0.0.1"). */
const ODD_IPV4_RE = /^(?:0x[0-9a-f]+|\d+)(?:\.(?:0x[0-9a-f]*|\d+)){0,3}\.?$/i;

export const LOOPBACK_TEXT = "a recorder can't be at this server's own address (localhost or 127.x.x.x)";
const LINK_LOCAL_TEXT = "a recorder can't be at a link-local or cloud metadata address (169.254.x.x, fe80::)";
const UNSPECIFIED_TEXT = "a recorder can't be at 0.0.0.0 or ::";
const SERVICE_TEXT = "that name belongs to this server's own services, not a recorder";
const ODD_IPV4_TEXT = 'write an IP address as four numbers, for example 192.168.1.64';
export const PRIVATE_TEXT = "this server does not connect to recorders on a private network (10.x, 172.16-31.x, 192.168.x, 100.64-127.x, fc00::/7): use the recorder's internet address, or let it dial in (ISUP or Auto Connect)";
const NOT_FOUND_TEXT = 'that address could not be found; check the name, or use the IP address';

/** @param {[string, number, 'ipv4'|'ipv6'][]} subnets */
const blockList = (subnets) => {
  const list = new BlockList();
  for (const [net, prefix, type] of subnets) list.addSubnet(net, prefix, type);
  return list;
};
// BlockList also matches IPv4-mapped IPv6 (::ffff:127.0.0.1) against the IPv4 subnets.
const LOOPBACK = blockList([['127.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6']]);
const LINK_LOCAL = blockList([['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6']]);
// 0.0.0.0/8 and the old IPv4-compatible IPv6 block (::/96, which holds :: and ::a.b.c.d).
const UNSPECIFIED = blockList([['0.0.0.0', 8, 'ipv4'], ['::', 96, 'ipv6']]);
// RFC 1918, carrier-grade NAT (RFC 6598) and unique-local IPv6 (RFC 4193).
const PRIVATE = blockList([['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'], ['fc00::', 7, 'ipv6']]);

/**
 * @param {string} ip  a valid IPv4 or IPv6 address
 * @returns {'loopback'|'link-local'|'unspecified'|''}
 */
function classifyIp(ip) {
  const type = isIP(ip) === 4 ? 'ipv4' : 'ipv6';
  const address = ip.split('%')[0]; // fe80::1%eth0: the zone is not part of the address
  if (LOOPBACK.check(address, type)) return 'loopback';
  if (LINK_LOCAL.check(address, type)) return 'link-local';
  if (UNSPECIFIED.check(address, type)) return 'unspecified';
  return '';
}

/**
 * Whether recorders on this computer (loopback) may be added: only while the server itself
 * listens on this computer alone, unless NVR_APP_ALLOW_LOCAL_RECORDERS is "1" or "0".
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [listenHost]
 */
export function allowLoopbackRecorders(env = process.env, listenHost = CONFIG.host) {
  const flag = env.NVR_APP_ALLOW_LOCAL_RECORDERS;
  if (flag === '1') return true;
  if (flag === '0') return false;
  const host = String(listenHost ?? '').replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || (isIP(host) !== 0 && classifyIp(host) === 'loopback');
}

/**
 * Why the server must not connect to this recorder address ('' when it may).
 * @param {string} host  as validated (a hostname, an IPv4 or an IPv6 address), '' for none
 * @param {{ allowLoopback?: boolean }} [opts]
 * @returns {string}
 */
export function forbiddenRecorderHost(host, { allowLoopback = false } = {}) {
  const name = String(host ?? '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (name === '') return '';
  let kind = '';
  if (isIP(name) !== 0) kind = classifyIp(name);
  else if (ODD_IPV4_RE.test(name)) return ODD_IPV4_TEXT;
  else if (name === 'localhost' || name.endsWith('.localhost')) kind = 'loopback';
  else if (METADATA_NAMES.has(name)) kind = 'link-local';
  else if (SERVICE_NAMES.has(name)) return SERVICE_TEXT;
  if (kind === 'loopback') return allowLoopback ? '' : LOOPBACK_TEXT;
  if (kind === 'link-local') return LINK_LOCAL_TEXT;
  if (kind === 'unspecified') return UNSPECIFIED_TEXT;
  return '';
}

/** NVR_APP_BLOCK_PRIVATE_TARGETS: "1" turns the private-network refusal on. @param {NodeJS.ProcessEnv} [env] */
export function blockPrivateRecorders(env = process.env) {
  return env.NVR_APP_BLOCK_PRIVATE_TARGETS === '1';
}

/** Why one resolved address may not be connected to ('' when it may). @param {string} ip */
function resolvedProblem(ip, allowLoopback) {
  const kind = classifyIp(ip);
  if (kind === 'loopback') return allowLoopback ? '' : LOOPBACK_TEXT;
  if (kind === 'link-local') return LINK_LOCAL_TEXT;
  if (kind === 'unspecified') return UNSPECIFIED_TEXT;
  return PRIVATE.check(ip.split('%')[0], isIP(ip) === 4 ? 'ipv4' : 'ipv6') ? PRIVATE_TEXT : '';
}

/**
 * With NVR_APP_BLOCK_PRIVATE_TARGETS on: why the server must not connect to this recorder address, judged on
 * every address the name resolves to ('' when it may; '' for no address). A name that does not resolve is
 * refused, since what it would resolve to later cannot be judged.
 * @param {string} host @param {{ allowLoopback?: boolean, lookup?: typeof dnsLookup }} [opts]
 * @returns {Promise<string>}
 */
export async function privateTargetProblem(host, { allowLoopback = false, lookup = dnsLookup } = {}) {
  const name = String(host ?? '').trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (name === '') return '';
  const addresses = isIP(name) !== 0
    ? [name]
    : await lookup(name, { all: true, verbatim: true }).then((found) => found.map((a) => a.address), () => []);
  if (addresses.length === 0) return NOT_FOUND_TEXT;
  return addresses.map((ip) => resolvedProblem(ip, allowLoopback)).find(Boolean) ?? '';
}

/**
 * Where the server sends a recorder's login: its address and ports, or (a recorder at another
 * site) the Registration ID it dials in with.
 * @param {{ host?: string, httpPort?: number|string, rtspPort?: number|string, sdkPort?: number|string,
 *   registrationId?: string }|null|undefined} nvr
 * @returns {string}
 */
export function connectionTarget(nvr) {
  const host = String(nvr?.host ?? '').trim().toLowerCase();
  if (!host) return `id:${String(nvr?.registrationId ?? '').trim()}`;
  return ['host', host, nvr?.httpPort, nvr?.rtspPort, nvr?.sdkPort].map((v) => String(v ?? '')).join('|');
}

/** Why a saved password may not be kept: it would go to another address. */
export const PASSWORD_AGAIN_TEXT = 'type the password again: the recorder address changed, and a saved password only goes to the address it was saved for';
