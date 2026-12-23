// Which server this app belongs to: config/server.json, put in when the installer is built.
import { readFileSync } from 'node:fs';

/**
 * @param {string} file
 * @returns {Readonly<{ url: string, name: string, caPem: string|null }>}
 *   caPem: the only root the server's certificate may come from; null uses the public ones
 */
export function readServerConfig(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`This copy of the app has no server set (config/server.json): ${err.message}`);
  }
  const url = new URL(String(raw.url ?? ''));
  if (url.protocol !== 'https:') throw new Error('The server address in config/server.json must start with https://');
  const caPem = raw.caPem ? String(raw.caPem) : null;
  if (caPem && !caPem.includes('-----BEGIN CERTIFICATE-----')) throw new Error('caPem in config/server.json is not a certificate.');
  if (caPem?.includes('PRIVATE KEY')) throw new Error('config/server.json must never hold a private key.');
  return Object.freeze({ url: url.href.endsWith('/') ? url.href : `${url.href}/`, name: String(raw.name || 'The server'), caPem });
}
