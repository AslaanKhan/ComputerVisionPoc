// The other networks behind the same router. In an office the recorders are often on one of their own, and
// nobody should have to know its addresses. The usual router addresses (x.1 and x.254) get one ping that dies
// after the first router (TTL 1), so only networks that router itself holds can answer, never anything beyond.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { lanInterfaces } from '../web/phone-links.js';

const HOME_PREFIX = '192.168';
const PING_MS = 1500;
const GIVE_UP_MS = 8000;
/** More than these would make the search too slow; a person can still name one. */
export const MAX_NEARBY = 8;
const ANSWER_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const thirdOf = (address) => Number(address.split('.')[2]);
const placeOf = (address) => address.split('.').slice(0, 3).join('.');

/** Pings them all at once from one Windows PowerShell; `prefixes` are made of numbers only. */
const scriptFor = (prefixes) => `
$opt = New-Object Net.NetworkInformation.PingOptions 1, $true
$data = New-Object byte[] 8
$asked = foreach ($p in ${prefixes.map((p) => `'${p}'`).join(',')}) { foreach ($i in 0..255) { foreach ($h in 1, 254) {
  $ip = "$p.$i.$h"
  [pscustomobject]@{ ip = $ip; task = (New-Object Net.NetworkInformation.Ping).SendPingAsync($ip, ${PING_MS}, $data, $opt) }
} } }
foreach ($a in $asked) { try { if ($a.task.Result.Status -eq 'Success') { $a.ip } } catch { } }`;

/** @param {string[]} prefixes such as "192.168" @returns {Promise<string[]>} the router addresses that answered */
export function pingRouters(prefixes) {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const shell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return new Promise((resolve, reject) => {
    execFile(shell, ['-NoProfile', '-NonInteractive', '-Command', scriptFor(prefixes)], { windowsHide: true, timeout: GIVE_UP_MS }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout.split(/\s+/).filter((line) => ANSWER_RE.test(line)));
    });
  });
}

/**
 * The networks next to this PC's own, nearest numbers first, written like "192.168.3.x". Never rejects.
 * @param {object} interfaces  as os.networkInterfaces() gives them
 * @param {{ ping?: typeof pingRouters, logger?: { warn: Function } }} [deps]
 * @returns {Promise<string[]>}
 */
export async function nearbyNetworks(interfaces, { ping = pingRouters, logger = { warn() {} } } = {}) {
  const lans = lanInterfaces(interfaces);
  if (!lans.length) return [];
  const prefixes = [...new Set([...lans.map(({ address }) => address.split('.').slice(0, 2).join('.')), HOME_PREFIX])];
  // Also those of virtual machines: they are on this PC, not in the office.
  const own = new Set(Object.values(interfaces).flat().filter((i) => i?.address?.includes('.')).map((i) => placeOf(i.address)));
  try {
    const places = [...new Set((await ping(prefixes)).map(placeOf))].filter((p) => !own.has(p));
    const near = thirdOf(lans[0].address);
    return places.toSorted((a, b) => Math.abs(thirdOf(`${a}.0`) - near) - Math.abs(thirdOf(`${b}.0`) - near)).slice(0, MAX_NEARBY).map((p) => `${p}.x`);
  } catch (err) {
    logger.warn(`Could not look for other networks nearby: ${err.message.split('\n')[0]}`);
    return [];
  }
}
