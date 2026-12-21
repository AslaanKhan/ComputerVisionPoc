// The browser that runs the lab while nobody is at the screen: a separate Chrome, Brave or Edge
// with its own profile in the findings folder, opening watch.html for the chosen cameras. It runs
// headless by default (WebGPU works there on this computer), with timers and video kept running
// when it is not visible. It is started again if it crashes, and closed when the lab server stops.
// Chrome and Brave come first because they play H.265 (most cameras here) and Edge does not
// without an add-on: with Edge the app would have to convert every camera's video to H.264.
import { spawn as spawnProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createKeeper } from './keeper.js';

const KEEP_RUNNING_FLAGS = Object.freeze([
  '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows',
  '--autoplay-policy=no-user-gesture-required', '--no-first-run', '--no-default-browser-check', '--disable-sync',
  '--mute-audio', '--disable-features=CalculateNativeWinOcclusion',
]);

/** Places a browser is usually installed on Windows, best first. */
export function browserCandidates(env = process.env) {
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = env.LOCALAPPDATA || '';
  return [
    env.LAB_BROWSER,
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    local && path.join(local, 'BraveSoftware', 'Brave-Browser', 'Application', 'brave.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
  ].filter(Boolean);
}

/** The first browser found, or null. */
export function findBrowser(env = process.env, exists = existsSync) {
  return browserCandidates(env).find((p) => exists(p)) ?? null;
}

/** Command-line arguments for the watcher browser. */
export function browserArgs({ profileDir, url, headless = true }) {
  const view = headless ? ['--headless=new', '--window-size=1280,800'] : ['--window-size=640,420', `--app=${url}`];
  return [`--user-data-dir=${profileDir}`, ...KEEP_RUNNING_FLAGS, ...view, ...(headless ? [url] : [])];
}

/** The watch page's address for these camera keys ("69ad3db5:16") and each one's stream ("main" or "sub"). */
export const watchUrl = (port, keys, streams = keys.map(() => 'main')) => `http://127.0.0.1:${port}/nvr/lab-tools/watch.html?cams=${keys.join(',')}&streams=${streams.join(',')}`;

function run(cmd, args) {
  return new Promise((resolve) => {
    spawnProcess(cmd, args, { stdio: 'ignore', windowsHide: true }).on('exit', () => resolve()).on('error', () => resolve());
  });
}

/** Ends every browser process using this profile folder (also one left over from an earlier run). */
export async function killByProfile(profileDir) {
  if (process.platform !== 'win32') return;
  const like = profileDir.replace(/'/g, "''");
  await run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Get-CimInstance Win32_Process -Filter "Name='msedge.exe' OR Name='chrome.exe' OR Name='brave.exe'" | Where-Object { $_.CommandLine -like '*${like}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`]);
}

/** Ends the browser and everything it started (Edge sometimes hands over to a second process and exits). */
export async function killBrowser(child, profileDir) {
  if (process.platform !== 'win32') { child.kill('SIGTERM'); return; }
  await run('taskkill', ['/PID', String(child.pid), '/T', '/F']);
  await killByProfile(profileDir);
}

/**
 * @param {{ profileDir: string, log?: (line: string) => void, env?: NodeJS.ProcessEnv }} options
 */
export function createWatchBrowser({ profileDir, log = () => {}, env = process.env }) {
  const exe = findBrowser(env);
  const headless = env.LAB_WATCH_WINDOW !== '1';
  let url = null;
  const keeper = createKeeper({
    name: 'watcher browser',
    spawn: () => spawnProcess(exe, browserArgs({ profileDir, url, headless }), { stdio: 'ignore', windowsHide: true }),
    kill: (child) => killBrowser(child, profileDir),
    log,
  });

  return Object.freeze({
    exe,
    /** Opens (or re-opens, if the page changed) the watch page at `nextUrl`. */
    async open(nextUrl) {
      if (!exe) throw new Error('No Chrome, Brave or Edge was found on this computer');
      if (url === nextUrl && keeper.status().wanted) return;
      if (keeper.status().wanted) await keeper.stop();
      url = nextUrl;
      keeper.start();
    },
    async close() {
      url = null;
      await keeper.stop();
    },
    /** Ends a browser left running by an earlier lab server. */
    cleanup: () => killByProfile(profileDir),
    status: () => ({ ...keeper.status(), browser: exe ? path.basename(exe) : null, headless, url }),
  });
}
