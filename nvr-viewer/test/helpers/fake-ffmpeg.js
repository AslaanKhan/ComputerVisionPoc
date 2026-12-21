// A stand-in for ffmpeg's process, for code that runs it with child_process.spawn: "-version"
// answers whether ffmpeg is there; any other run writes some bytes to its last argument (the
// output file) and ends cleanly on "q", or fails at once when told to.
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';

/**
 * @param {{ present?: boolean, bytes?: number, failWith?: number|null, stderr?: string }} [opts]
 *   present: ffmpeg is installed; bytes: written per run; failWith: exit code right after start
 */
export function fakeFfmpeg({ present = true, bytes = 2048, failWith = null, stderr = '' } = {}) {
  const runs = [];
  const probes = [];
  const spawnFn = (bin, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (signal) => { child.killedWith = signal; setImmediate(() => child.emit('exit', null)); };
    if (args.includes('-version')) {
      probes.push(bin);
      setImmediate(() => (present
        ? child.emit('exit', 0)
        : child.emit('error', Object.assign(new Error(`spawn ${bin} ENOENT`), { code: 'ENOENT' }))));
      return child;
    }
    const output = args[args.length - 1];
    const run = { bin, args, output, child, stdin: [] };
    runs.push(run);
    if (bytes > 0) writeFileSync(output, Buffer.alloc(bytes, 1));
    child.stdin = {
      write: (data) => { run.stdin.push(String(data)); if (String(data) === 'q') setImmediate(() => child.emit('exit', 0)); },
      on() {},
    };
    if (failWith !== null) {
      setImmediate(() => { if (stderr) child.stderr.emit('data', Buffer.from(stderr)); child.emit('exit', failWith); });
    }
    return child;
  };
  return { spawnFn, runs, probes };
}

/** Timers that only fire when asked, so tests can make "ten minutes later" happen at once. */
export function manualTimers() {
  const pending = new Map();
  let next = 0;
  return {
    setTimer: (fn, ms) => { next += 1; pending.set(next, { fn, ms }); return next; },
    clearTimer: (id) => { pending.delete(id); },
    /** Runs the timers set for exactly `ms` (or all of them). */
    fire: (ms) => {
      const due = [...pending.entries()].filter(([, t]) => ms === undefined || t.ms === ms);
      due.forEach(([id]) => pending.delete(id));
      due.forEach(([, t]) => t.fn());
      return due.length;
    },
    delays: () => [...pending.values()].map((t) => t.ms),
  };
}
