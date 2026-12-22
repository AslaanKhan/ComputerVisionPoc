// A small GET for the load test: http or https, optional Basic login (from the environment, never
// from the command line), optional acceptance of a self-signed certificate (the VM's Caddy CA).
import http from 'node:http';
import https from 'node:https';

const TIMEOUT_MS = 20_000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

/**
 * @param {string} url
 * @param {{ authorization?: string, insecure?: boolean, timeoutMs?: number }} [opts]
 * @returns {Promise<{ status: number, ms: number, json: unknown }>} json is null when the body is not JSON
 */
export function getJson(url, { authorization = '', insecure = false, timeoutMs = TIMEOUT_MS } = {}) {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? https : http;
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const req = lib.get(target, {
      headers: authorization ? { Authorization: authorization } : {},
      rejectUnauthorized: !insecure, timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY_BYTES) { req.destroy(new Error('answer too large')); return; }
        chunks.push(c);
      });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { json = null; }
        resolve({ status: res.statusCode ?? 0, ms: Math.round(performance.now() - started), json });
      });
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error(`no answer within ${timeoutMs / 1000} s`)));
    req.on('error', reject);
  });
}

/**
 * "Basic …" from NVR_LOAD_AUTH="user:password" (for a deployment behind Basic Auth), or ''.
 * @param {string|undefined} raw @returns {string}
 */
export function basicAuthFrom(raw) {
  const text = String(raw ?? '');
  if (!text.includes(':')) return '';
  return `Basic ${Buffer.from(text).toString('base64')}`;
}
