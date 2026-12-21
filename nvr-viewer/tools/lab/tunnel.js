// Keeps the SSH tunnel to test8 open for the lab: port 8794 on this computer reaches the app
// (127.0.0.1:8787 on test8). ssh is started again when it exits (2 s, 4 s … 60 s apart), and when
// the app stops answering through it for 15 s (a stalled tunnel), checked every 30 s.
// Usage: npm run tunnel   (LAB_TUNNEL_HOST=root@test8.logimeter.com LAB_TUNNEL_KEY=~/.ssh/id_rsa
//        LAB_TUNNEL_PORT=8794 LAB_TUNNEL_TARGET=127.0.0.1:8787 by default). Nothing secret is printed.
import { spawn as spawnProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createKeeper } from './keeper.js';

export const CHECK_EVERY_MS = 30_000;
export const CHECK_TIMEOUT_MS = 15_000;
export const FIRST_CHECK_AFTER_MS = 20_000; // give ssh time to log in before the first check

/** The tunnel's settings from the environment. */
export function tunnelConfig(env = process.env) {
  const port = Number(env.LAB_TUNNEL_PORT || 8794);
  return Object.freeze({
    host: env.LAB_TUNNEL_HOST || 'root@test8.logimeter.com',
    key: (env.LAB_TUNNEL_KEY || '~/.ssh/id_rsa').replace(/^~(?=[/\\])/, os.homedir()),
    port,
    target: env.LAB_TUNNEL_TARGET || '127.0.0.1:8787',
    checkUrl: env.LAB_TUNNEL_CHECK || `http://127.0.0.1:${port}/api/nvrs`,
  });
}

/** ssh's arguments: no prompts, quit if the port cannot be forwarded, notice a dead link in ~45 s. */
export function sshArgs({ host, key, port, target }) {
  return ['-i', path.normalize(key), '-o', 'BatchMode=yes', '-o', 'ExitOnForwardFailure=yes', '-o', 'ServerAliveInterval=15',
    '-o', 'ServerAliveCountMax=3', '-N', '-L', `${port}:${target}`, host];
}

/** Whether the app answers through the tunnel within the time limit (any HTTP answer counts). */
export async function appAnswers(url, timeoutMs = CHECK_TIMEOUT_MS, fetchImpl = fetch) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    await res.body?.cancel();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{ spawn: () => object, kill: (child: object) => void | Promise<void>, check: () => Promise<boolean>,
 *   timers?: typeof globalThis, now?: () => number, log?: (line: string) => void, checkEveryMs?: number, firstCheckMs?: number }} deps
 */
export function createTunnelKeeper({ spawn, kill, check, timers = globalThis, now = Date.now, log = () => {}, checkEveryMs = CHECK_EVERY_MS, firstCheckMs = FIRST_CHECK_AFTER_MS }) {
  const keeper = createKeeper({ name: 'ssh tunnel', spawn, kill, timers, now, log });
  let timer = null;
  let checking = false;
  let stopped = true;
  const health = { lastCheckAt: null, lastOk: null, failures: 0 };

  async function tick() {
    if (stopped || checking) return schedule(checkEveryMs);
    const st = keeper.status();
    if (!st.running || now() - st.startedAt < firstCheckMs) return schedule(checkEveryMs);
    checking = true;
    try {
      const ok = await check();
      Object.assign(health, { lastCheckAt: now(), lastOk: ok, failures: ok ? 0 : health.failures + 1 });
      if (!ok && !stopped) await keeper.restart('the app did not answer through the tunnel');
    } finally {
      checking = false;
    }
    return schedule(checkEveryMs);
  }

  function schedule(ms) {
    timers.clearTimeout(timer);
    timer = stopped ? null : timers.setTimeout(tick, ms);
  }

  return Object.freeze({
    start() {
      stopped = false;
      keeper.start();
      schedule(firstCheckMs);
    },
    async stop() {
      stopped = true;
      timers.clearTimeout(timer);
      await keeper.stop();
    },
    tick,
    status: () => ({ ...keeper.status(), ...health }),
  });
}

function killTree(child) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') { child.kill('SIGTERM'); resolve(); return; }
    spawnProcess('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('exit', () => resolve()).on('error', () => resolve());
  });
}

function main() {
  const config = tunnelConfig();
  const log = (line) => process.stderr.write(`${new Date().toISOString()} ${line}\n`);
  const tunnel = createTunnelKeeper({
    spawn: () => {
      const child = spawnProcess('ssh', sshArgs(config), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
      child.stderr.on('data', (d) => log(`ssh: ${String(d).trim()}`));
      log(`ssh tunnel starting: 127.0.0.1:${config.port} → ${config.target} on ${config.host.replace(/^.*@/, '')}`);
      return child;
    },
    kill: killTree,
    check: () => appAnswers(config.checkUrl),
    log,
  });
  tunnel.start();
  const quit = () => tunnel.stop().finally(() => process.exit(0));
  process.on('SIGINT', quit);
  process.on('SIGTERM', quit);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
