// The client's address for a request (user-management spec §10.6 "Proxy", §9.1 request context).
// It is the socket's own address, unless the request came through our trusted proxy (Caddy, with
// the shared secret: guard.js createProxyGuard). Then it is the last X-Forwarded-For entry, the one
// Caddy added for the address it saw; earlier entries come from the client and may be forged.
import { isIP } from 'node:net';

const MAPPED_V4_RE = /^::ffff:(?=\d{1,3}(?:\.\d{1,3}){3}$)/i;

/**
 * An address without the IPv4-mapped IPv6 prefix ("::ffff:10.0.0.5" -> "10.0.0.5").
 * @param {unknown} address @returns {string}
 */
export const plainAddress = (address) => String(address ?? '').trim().replace(MAPPED_V4_RE, '');

/**
 * The last X-Forwarded-For entry, or '' when there is none or it is not an IP address.
 * @param {string|string[]|undefined} header @returns {string}
 */
export function lastForwardedHop(header) {
  const raw = Array.isArray(header) ? header.join(',') : String(header ?? '');
  const last = plainAddress(raw.split(',').at(-1));
  return isIP(last) ? last : '';
}

/**
 * @param {import('node:http').IncomingMessage|{ socket?: { remoteAddress?: string }, headers?: object }} req
 * @param {{ trusted?: boolean }} [opts]  trusted: the request carried the proxy's secret
 * @returns {string} '' when the socket has no address (a closed one)
 */
export function clientIp(req, { trusted = false } = {}) {
  const socketIp = plainAddress(req?.socket?.remoteAddress);
  if (!trusted) return socketIp;
  return lastForwardedHop(req?.headers?.['x-forwarded-for']) || socketIp;
}
