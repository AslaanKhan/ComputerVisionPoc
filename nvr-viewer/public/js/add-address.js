// Reads what people paste as a recorder address ("http://192.168.1.5:8080/doc/page/login.asp")
// and splits it into the parts the server expects. Pure, no DOM.

const HOSTNAME_RE = /^(?=.{1,253}$)([a-zA-Z0-9-]{1,63}\.)*[a-zA-Z0-9-]{1,63}$/;
const IPV6_RE = /^[0-9a-f:.]+$/i;
const SCHEME_RE = /^(https?):\/\//i;
const MAX_PORT = 65535;

const toPort = (text) => {
  if (text === undefined) return undefined;
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= MAX_PORT ? n : NaN;
};

/** Splits "host", "host:port", "[v6]:port" or a bare IPv6 address. */
function splitHostPort(text) {
  const bracketed = /^\[([^\]]+)\](?::(\d{1,5}))?$/.exec(text);
  if (bracketed) return { host: bracketed[1], port: toPort(bracketed[2]) };
  const colons = (text.match(/:/g) ?? []).length;
  if (colons === 1) {
    const [host, port] = text.split(':');
    return { host, port: /^\d{1,5}$/.test(port) ? toPort(port) : NaN };
  }
  return { host: text, port: undefined };
}

/**
 * Parses a typed or pasted recorder address.
 * @param {string} raw
 * @returns {{ host: string, port?: number, https?: boolean, valid: boolean }}
 *   port/https only when the text named them; valid=false when it is not a usable address
 */
export function parseAddress(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return { host: '', valid: false };
  const scheme = SCHEME_RE.exec(trimmed);
  const https = scheme ? scheme[1].toLowerCase() === 'https' : undefined;
  const rest = (scheme ? trimmed.slice(scheme[0].length) : trimmed).replace(/[/?#].*$/, '');
  const { host, port } = splitHostPort(rest);
  const hostOk = HOSTNAME_RE.test(host) || (host.includes(':') && IPV6_RE.test(host));
  const portOk = port === undefined || !Number.isNaN(port);
  return {
    host,
    ...(port !== undefined && portOk ? { port } : {}),
    ...(https !== undefined ? { https } : {}),
    valid: hostOk && portOk,
  };
}
