/** Wraps IPv6 literals in brackets so they can be used inside URLs. */
export function formatHost(host) {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}
