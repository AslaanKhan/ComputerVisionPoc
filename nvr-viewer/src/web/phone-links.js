/**
 * Addresses of this app that a phone on the same network could open, for the "Show QR" dialog
 * when the page itself is open at localhost. The app has no login of its own, so this is off
 * unless NVR_APP_PHONE_LINKS=1, never offered behind a reverse proxy (base path or allowed host
 * names set) or in a container, and /api/status shows it only to a local, direct request.
 */
import { hostOfHeader, isLoopbackHost } from '../../public/js/loopback.js';

const ANY_HOST = new Set(['0.0.0.0', '::', '']);
const MAX_LINKS = 4;
/** Adapters of virtual machines, WSL and containers: a phone cannot reach them. */
const VIRTUAL_NAME_RE = /vEthernet|WSL|Hyper-V|VirtualBox|vboxnet|VMware|VMnet|docker|^br-|^veth|virbr|podman|cni/i;
/** VirtualBox's default host-only network. */
const VIRTUAL_ADDRESS_RE = /^192\.168\.56\./;
/** Names that look like the computer's own Wi-Fi or cable: listed first (Node does not report gateways). */
const PHYSICAL_NAME_RE = /^(wi-?fi|wlan|wl|ethernet|eth|en)/i;

/** 10/8, 172.16/12, 192.168/16: the ranges a home or office network uses. */
export function isPrivateIpv4(address) {
  const parts = String(address).split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** This computer's own networks (not of virtual machines), physical-looking adapters first. @returns {{ address: string, cidr: string }[]} */
export function lanInterfaces(interfaces) {
  const entries = Object.entries(interfaces ?? {}).filter(([name]) => !VIRTUAL_NAME_RE.test(name));
  const ranked = [...entries].sort(([a], [b]) => Number(PHYSICAL_NAME_RE.test(b)) - Number(PHYSICAL_NAME_RE.test(a)));
  return ranked.flatMap(([, list]) => (Array.isArray(list) ? list : []))
    .filter((i) => i && !i.internal && (i.family === 'IPv4' || i.family === 4) && isPrivateIpv4(i.address) && !VIRTUAL_ADDRESS_RE.test(i.address))
    .map(({ address, cidr }) => ({ address, cidr }));
}
const lanAddresses = (interfaces) => lanInterfaces(interfaces).map((i) => i.address);

/**
 * @param {{ interfaces: ReturnType<typeof import('node:os').networkInterfaces>|null, host: string, port: number,
 *   enabled?: boolean, basePath?: string, allowedHosts?: readonly string[], inContainer?: boolean }} opts
 * @returns {string[]} e.g. ["http://192.168.1.5:8795/"]
 */
export function phoneLinks({ interfaces, host, port, enabled = false, basePath = '', allowedHosts = [], inContainer = false }) {
  if (enabled !== true || inContainer || basePath || allowedHosts?.length) return [];
  if (isLoopbackHost(String(host)) || !Number.isInteger(port) || port < 1 || port > 65535) return [];
  const addresses = lanAddresses(interfaces);
  const usable = ANY_HOST.has(String(host)) ? addresses : addresses.filter((a) => a === host);
  return [...new Set(usable)].slice(0, MAX_LINKS).map((a) => `http://${a}:${port}/`);
}

/**
 * True for a page opened on this computer straight from the app (Host is loopback, no proxy in between).
 * @param {Record<string, string|string[]|undefined>|undefined} headers  Node's lower-cased request headers
 */
export function isLocalDirectRequest(headers) {
  if (!headers) return false;
  if (Object.keys(headers).some((name) => name.toLowerCase().startsWith('x-forwarded-') || name.toLowerCase() === 'forwarded')) return false;
  return isLoopbackHost(hostOfHeader(headers.host));
}
