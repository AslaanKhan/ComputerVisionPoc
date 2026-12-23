// A video server (go2rtc) can outlive an engine that crashed. It is ended at the next start, only when
// the process with its number still is our own go2rtc.exe: Windows gives numbers out again.
import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** The program a process runs, or '' when there is none. @param {number} pid */
async function programOf(pid) {
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(shell, ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction SilentlyContinue).Path`], { windowsHide: true })
    .catch(() => ({ stdout: '' }));
  return stdout.trim();
}

/** @param {string} binary  our go2rtc.exe @returns {(pid: number) => Promise<void>} */
export function createLeftoverEnder(binary, { program = programOf, kill = process.kill } = {}) {
  return async (pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return;
    try { kill(pid, 0); } catch { return; }
    if (path.normalize(await program(pid)).toLowerCase() !== path.normalize(binary).toLowerCase()) return;
    kill(pid);
  };
}
