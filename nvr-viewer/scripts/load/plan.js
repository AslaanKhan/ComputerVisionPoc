// Options and the summary of a load test (no I/O here, so it is unit tested).
import { isIP } from 'node:net';

export const LIMITS = Object.freeze({
  viewers: [1, 50], cameras: [1, 16], secs: [10, 600], ramp: [0, 120], recEvery: [0, 600], streams: 200,
});
const DEFAULTS = Object.freeze({ viewers: 2, cameras: 2, secs: 60, ramp: 5, recEvery: 30, quality: 'sub' });
const NVR_ID_RE = /^[a-f0-9]{8}$/;
const KNOWN_FLAGS = new Set(['url', 'viewers', 'cameras', 'quality', 'secs', 'ramp', 'rec-every', 'nvr', 'pid',
  'insecure', 'allow-remote', 'json']);

/** @typedef {{ url: string, viewers: number, cameras: number, quality: 'sub'|'main', secs: number,
 *   ramp: number, recEvery: number, nvr: string, pids: number[], insecure: boolean, allowRemote: boolean, json: boolean }} Options */

const isLoopback = (host) => {
  const name = host.replace(/^\[|\]$/g, '').toLowerCase();
  return name === 'localhost' || name === '::1' || (isIP(name) === 4 && name.startsWith('127.'));
};

const whole = (raw, [min, max], fallback, label) => {
  if (raw === undefined) return { value: fallback };
  const n = Number(raw);
  return Number.isInteger(n) && n >= min && n <= max ? { value: n } : { error: `--${label} must be a whole number from ${min} to ${max}.` };
};

/** "--key value" and "--flag" pairs into an object. @param {string[]} argv */
export function readArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const key = /^--([a-z][a-z-]*)$/.exec(argv[i])?.[1];
    if (!key) return { error: `Unexpected "${argv[i]}".` };
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i += 1; }
  }
  return { value: out };
}

/**
 * Checks the options. Anything but this computer needs --allow-remote: a load test on a real
 * deployment loads its recorders' upload and needs the owner's go-ahead.
 * @param {string[]} argv @returns {{ value?: Options, error?: string }}
 */
export function parseOptions(argv) {
  const args = readArgs(argv);
  if (args.error) return args;
  const a = args.value;
  const unknown = Object.keys(a).find((k) => !KNOWN_FLAGS.has(k));
  if (unknown) return { error: `Unknown option --${unknown}.` };
  let url;
  try { url = new URL(String(a.url ?? '')); } catch { return { error: '--url is required, e.g. --url http://127.0.0.1:8787' }; }
  if (!['http:', 'https:'].includes(url.protocol)) return { error: '--url must start with http:// or https://' };
  if (!isLoopback(url.hostname) && a['allow-remote'] !== true) {
    return { error: `${url.hostname} is not this computer. A load test there loads the recorders' upload: add --allow-remote only with the owner's go-ahead.` };
  }
  const nums = {
    viewers: whole(a.viewers, LIMITS.viewers, DEFAULTS.viewers, 'viewers'),
    cameras: whole(a.cameras, LIMITS.cameras, DEFAULTS.cameras, 'cameras'),
    secs: whole(a.secs, LIMITS.secs, DEFAULTS.secs, 'secs'),
    ramp: whole(a.ramp, LIMITS.ramp, DEFAULTS.ramp, 'ramp'),
    recEvery: whole(a['rec-every'], LIMITS.recEvery, DEFAULTS.recEvery, 'rec-every'),
  };
  const bad = Object.values(nums).find((n) => n.error);
  if (bad) return { error: bad.error };
  if (nums.recEvery.value !== 0 && nums.recEvery.value < 10) return { error: '--rec-every must be 0 (off) or at least 10 seconds.' };
  if (nums.viewers.value * nums.cameras.value > LIMITS.streams) return { error: `At most ${LIMITS.streams} streams in all (viewers × cameras).` };
  const quality = a.quality ?? DEFAULTS.quality;
  if (!['sub', 'main'].includes(quality)) return { error: '--quality must be sub or main.' };
  const nvr = a.nvr === undefined ? '' : String(a.nvr);
  if (nvr && !NVR_ID_RE.test(nvr)) return { error: '--nvr must be a recorder id (8 hex characters).' };
  const pids = a.pid === undefined ? [] : String(a.pid).split(',').map(Number);
  if (pids.some((p) => !Number.isInteger(p) || p <= 0)) return { error: '--pid must be process ids, e.g. --pid 1234 or --pid 1234,5678.' };
  return {
    value: Object.freeze({
      url: url.href.replace(/\/$/, ''), quality, nvr, pids, insecure: a.insecure === true, allowRemote: a['allow-remote'] === true,
      json: a.json === true, ...Object.fromEntries(Object.entries(nums).map(([k, v]) => [k, v.value])),
    }),
  };
}

/** Median, 90th percentile and highest of a list of numbers; null when empty. @param {number[]} list */
export function spreadOf(list) {
  const sorted = list.filter(Number.isFinite).sort((x, y) => x - y);
  if (!sorted.length) return null;
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
  return { median: at(0.5), p90: at(0.9), max: sorted.at(-1), n: sorted.length };
}

/** How many times each error text happened. @param {string[]} errors */
export const countErrors = (errors) => errors.filter(Boolean).reduce((acc, e) => ({ ...acc, [e]: (acc[e] ?? 0) + 1 }), {});

/**
 * The summary of a run.
 * @param {{ live: import('./live-viewer.js').ViewerResult[], api: { path: string, status: number, ms: number, error: string }[],
 *   usage: object[]|null, secs: number }} run
 */
export function summarize({ live, api, usage, secs }) {
  const played = live.filter((r) => r.firstVideoMs !== null);
  const totalBytes = live.reduce((sum, r) => sum + r.bytes, 0);
  const playedBytes = played.reduce((sum, r) => sum + r.bytes, 0);
  const playedSecs = played.reduce((sum, r) => sum + (r.playMs ?? secs * 1000) / 1000, 0);
  const apiFailed = api.filter((r) => r.error || r.status < 200 || r.status >= 300);
  return {
    live: {
      streams: live.length, playing: played.length, errors: countErrors(live.map((r) => r.error)),
      firstVideoMs: spreadOf(played.map((r) => r.firstVideoMs)),
      longestStallMs: spreadOf(played.map((r) => r.longestGapMs)),
      totalMb: Math.round((totalBytes / 1048576) * 10) / 10,
      // Bits over each stream's own play time (streams start at different times during the ramp).
      kbpsPerStream: playedSecs > 0 ? Math.round((playedBytes * 8) / 1000 / playedSecs) : 0,
    },
    api: {
      requests: api.length, failed: apiFailed.length,
      errors: countErrors(apiFailed.map((r) => r.error || `HTTP ${r.status} ${r.path}`)),
      ms: spreadOf(api.filter((r) => !r.error).map((r) => r.ms)),
    },
    usage,
  };
}
