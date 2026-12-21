import http from 'node:http';
import https from 'node:https';

const MAX_RESPONSE_BYTES = 20 * 1024 * 1024;
const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNRESET', 'EADDRNOTAVAIL',
]);

export class RequestError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'RequestError';
    this.code = code;
    this.cause = cause;
  }
}

function toRequestError(err) {
  if (err instanceof RequestError) return err;
  const code = UNREACHABLE_CODES.has(err.code) ? 'UNREACHABLE' : 'NETWORK';
  return new RequestError(code, err.message, err);
}

/**
 * Minimal HTTP(S) request returning the whole body as a Buffer.
 * TLS verification is off on purpose: NVRs ship self-signed certificates and are
 * only reached on a LAN or through a VPN.
 */
export function httpRequest({ method = 'GET', url, headers = {}, body, timeoutMs = 8000 }) {
  const target = new URL(url);
  const transport = target.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    const req = transport.request(
      target,
      { method, headers, timeout: timeoutMs, rejectUnauthorized: false },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new RequestError('TOO_LARGE', 'Response is larger than 20 MB'));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({
          status: res.statusCode,
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks),
        }));
        res.on('error', (err) => reject(toRequestError(err)));
      },
    );
    req.on('timeout', () => req.destroy(new RequestError('TIMEOUT', `No response within ${timeoutMs} ms`)));
    req.on('error', (err) => reject(toRequestError(err)));
    if (body) req.write(body);
    req.end();
  });
}
