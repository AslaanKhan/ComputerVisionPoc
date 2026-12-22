// CPU and memory of the app's processes (the Node app and everything it started, such as go2rtc
// and its ffmpeg) during a load test. Every sample looks for the whole process tree again, so
// processes started during the test are counted too. Linux: /proc (also from a container started
// with --pid host). Windows: one PowerShell call per sample. CPU is in % of one core; memory is the
// resident set (working set on Windows) in MB.
import { execFile } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const CLOCK_TICKS = 100; // USER_HZ on Linux (getconf CLK_TCK)
const MAX_PIDS = 32;
const POWERSHELL_TIMEOUT_MS = 10_000;
const WIN_TICKS_PER_SEC = 10_000_000; // Win32_Process times are in 100 ns units

/** @typedef {{ pid: number, name: string, cpuSecs: number, rssMb: number }} Reading */
/** @typedef {Reading & { ppid: number }} TreeReading */

/**
 * One /proc/<pid>/stat line and the VmRSS of /proc/<pid>/status, read into a Reading.
 * @param {number} pid @param {string} stat @param {string} status @returns {Reading|null}
 */
export function parseProcStat(pid, stat, status) {
  const close = stat.lastIndexOf(')');
  if (close < 0) return null;
  const name = stat.slice(stat.indexOf('(') + 1, close);
  const fields = stat.slice(close + 2).split(' '); // fields[0] is field 3 (state)
  const ticks = Number(fields[11]) + Number(fields[12]); // utime (14) + stime (15)
  const rssKb = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? NaN);
  if (!Number.isFinite(ticks) || !Number.isFinite(rssKb)) return null;
  return { pid, name, cpuSecs: ticks / CLOCK_TICKS, rssMb: rssKb / 1024 };
}

/** The parent pid in a /proc/<pid>/stat line. @param {string} stat @returns {number} */
export const parentOf = (stat) => Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);

/**
 * The given processes and all their descendants (children, grandchildren…), at most MAX_PIDS.
 * @param {number[]} roots @param {{ pid: number, ppid: number }[]} all @returns {Set<number>}
 */
export function descendantsOf(roots, all) {
  const live = new Set(all.map((p) => p.pid));
  const found = new Set(roots.filter((pid) => live.has(pid)));
  let grew = true;
  while (grew && found.size < MAX_PIDS) {
    grew = false;
    for (const p of all) {
      if (found.size >= MAX_PIDS) break;
      if (!found.has(p.pid) && found.has(p.ppid)) { found.add(p.pid); grew = true; }
    }
  }
  return found;
}

/** @param {number[]} roots @returns {Promise<TreeReading[]>} */
async function linuxTree(roots) {
  const stats = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    const stat = await readFile(`/proc/${entry}/stat`, 'utf8').catch(() => '');
    if (stat) stats.push({ pid: Number(entry), ppid: parentOf(stat), stat });
  }
  const wanted = descendantsOf(roots, stats);
  const out = [];
  for (const { pid, ppid, stat } of stats.filter((s) => wanted.has(s.pid))) {
    const status = await readFile(`/proc/${pid}/status`, 'utf8').catch(() => '');
    const reading = status ? parseProcStat(pid, stat, status) : null;
    if (reading) out.push({ ...reading, ppid });
  }
  return out;
}

const WIN_QUERY = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,KernelModeTime,UserModeTime,WorkingSetSize | ConvertTo-Json -Compress';

/**
 * Win32_Process rows (as ConvertTo-Json prints them) into readings.
 * @param {string} json @returns {TreeReading[]}
 */
export function parseWindowsProcesses(json) {
  const value = JSON.parse(json || '[]');
  return (Array.isArray(value) ? value : [value]).map((p) => ({
    pid: Number(p.ProcessId),
    ppid: Number(p.ParentProcessId),
    name: String(p.Name ?? ''),
    cpuSecs: (Number(p.KernelModeTime) + Number(p.UserModeTime)) / WIN_TICKS_PER_SEC || 0,
    rssMb: Number(p.WorkingSetSize) / 1048576 || 0,
  }));
}

/** @param {number[]} roots @returns {Promise<TreeReading[]>} */
async function windowsTree(roots) {
  const { stdout } = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WIN_QUERY],
    { windowsHide: true, timeout: POWERSHELL_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 });
  const all = parseWindowsProcesses(stdout);
  const wanted = descendantsOf(roots, all);
  return all.filter((p) => wanted.has(p.pid));
}

/**
 * Samples the given processes and their descendants, one sample after another, `everyMs` apart.
 * @param {number[]} pids
 * @param {{ everyMs?: number, platform?: string, readTree?: (roots: number[]) => Promise<TreeReading[]> }} [opts]
 */
export async function createUsageSampler(pids, { everyMs = 2000, platform = process.platform, readTree } = {}) {
  const roots = pids.filter((p) => Number.isInteger(p) && p > 0).slice(0, MAX_PIDS);
  if (!roots.length) return null;
  const read = readTree ?? (platform === 'linux' ? linuxTree : windowsTree);
  const series = new Map(); // pid -> { name, cpu: number[], rss: number[] }
  let last = new Map();
  let lastAt = 0;
  let timer = null;
  let running = false;
  let inFlight = Promise.resolve();

  const record = (readings, now) => {
    for (const r of readings) {
      const row = series.get(r.pid) ?? { name: r.name, cpu: [], rss: [] };
      const before = last.get(r.pid);
      if (before && now > lastAt) row.cpu.push(Math.max(0, ((r.cpuSecs - before.cpuSecs) / ((now - lastAt) / 1000)) * 100));
      row.rss.push(r.rssMb);
      series.set(r.pid, row);
    }
    last = new Map(readings.map((r) => [r.pid, r]));
    lastAt = now;
  };
  const sample = async () => {
    const readings = await read(roots).catch(() => null);
    if (readings) record(readings, performance.now()); // the time the numbers were read
  };
  const loop = () => {
    inFlight = sample().finally(() => { if (running) timer = setTimeout(loop, everyMs); });
  };

  await sample();
  return Object.freeze({
    start() { running = true; timer = setTimeout(loop, everyMs); },
    async stop() {
      running = false;
      clearTimeout(timer);
      await inFlight;
      await sample();
      return summarizeUsage(series);
    },
  });
}

/**
 * Per process: average and highest CPU %, highest and last memory.
 * @param {Map<number, { name: string, cpu: number[], rss: number[] }>} series
 */
export function summarizeUsage(series) {
  const round = (n) => Math.round(n * 10) / 10;
  return [...series.entries()].map(([pid, { name, cpu, rss }]) => ({
    pid, name,
    cpuAvg: cpu.length ? round(cpu.reduce((a, b) => a + b, 0) / cpu.length) : null,
    cpuMax: cpu.length ? round(Math.max(...cpu)) : null,
    rssMaxMb: rss.length ? round(Math.max(...rss)) : null,
    rssEndMb: rss.length ? round(rss.at(-1)) : null,
  }));
}
