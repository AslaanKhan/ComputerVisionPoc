// A stand-in for ffmpeg saving a recording that it reads back from go2rtc, on a simulated clock,
// with the source's behaviour at its end as seen against ffmpeg 5.1 and go2rtc 1.11:
//   - the recording arrives at its own pace (go2rtc's ffmpeg reads it with -re), `secs` long,
//     frames at 0, 1/fps, ..., so the last one is a frame short of `secs` and -t never ends it;
//   - at its end go2rtc opens the source again after `gapMs` (the gateway plays the same range
//     once more) and the timestamps start over; the MP4 muxer then squeezes each repeated frame
//     one tick past the last ("Non-monotonous DTS"), so the reported media time stays put;
//   - or, with `restarts: false` (a CP Plus download that answers 410 once it is over), nothing
//     comes again and ffmpeg's input gives up after `timeoutMs` (its RTSP -timeout).
// "q" is read between packets only: while the source is silent ffmpeg ends when the next packet
// or the timeout comes, without writing that packet (ffmpeg 5.1 checks the keyboard first).
// -progress reports (frame=, out_time_us=, progress=) go to stdout every 250 ms while packets come.
import { EventEmitter } from 'node:events';
import { writeFileSync } from 'node:fs';

const REPORT_MS = 250;
const TICK_US = 1e6 / 90_000; // one tick of the MP4 track's time base

/** A clock that only moves when told, running due timers in order (setTimer/clearTimer like setTimeout). */
export function simClock() {
  let now = 0;
  let next = 0;
  const timers = new Map();
  const clock = {
    now: () => now,
    setTimer: (fn, ms) => { next += 1; timers.set(next, { fn, at: now + Math.max(0, ms) }); return next; },
    clearTimer: (id) => { timers.delete(id); },
    /** Moves the clock on by `ms`, running every timer that falls due on the way. */
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = until;
    },
  };
  return clock;
}

/**
 * @param {{ clock: ReturnType<typeof simClock>, secs: number, fps?: number, startMs?: number,
 *   gapMs?: number, restarts?: boolean, timeoutMs?: number }} opts
 *   startMs: before the first frame (go2rtc starts the source)
 */
export function restartingSource({ clock, secs, fps = 25, startMs = 1_500, gapMs = 5_000, restarts = true, timeoutMs = 30_000 }) {
  const runs = [];
  const frameMs = 1000 / fps;
  const perPass = Math.round(secs * fps);

  function run(args) {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdout = new EventEmitter();
    const output = args[args.length - 1];
    const limitUs = Number(args[args.indexOf('-t') + 1]) * 1e6;
    const progress = args.includes('-progress');
    const state = {
      args, output, child, stdin: [], written: [], passes: 0, exitedAt: null, code: undefined,
    };
    runs.push(state);
    writeFileSync(output, Buffer.alloc(1024, 1));
    let frames = 0;
    let lastDtsUs = null;
    let maxOutUs = 0;
    let quitAsked = false;
    let flowing = false;
    let silenceTimer = null;
    let reportTimer = null;
    let frameTimer = null;
    let lastReported = 0;

    const exit = (code) => {
      if (state.exitedAt !== null) return;
      state.exitedAt = clock.now();
      state.code = code;
      [silenceTimer, reportTimer, frameTimer].forEach((t) => clock.clearTimer(t));
      if (progress) child.stdout.emit('data', Buffer.from(`frame=${frames}\nout_time_us=${Math.round(maxOutUs)}\nprogress=end\n`));
      setImmediate(() => child.emit('exit', code));
    };
    const report = () => {
      reportTimer = clock.setTimer(report, REPORT_MS);
      if (!progress || frames === lastReported) return; // ffmpeg 5.1 reports between packets only
      lastReported = frames;
      // Written in two pieces, as a pipe may hand them over.
      const text = `frame=${frames}\nfps=${fps}\nout_time_us=${Math.round(maxOutUs)}\nout_time=x\nprogress=continue\n`;
      child.stdout.emit('data', Buffer.from(text.slice(0, 9)));
      child.stdout.emit('data', Buffer.from(text.slice(9)));
    };
    const silent = () => {
      flowing = false;
      clock.clearTimer(silenceTimer);
      silenceTimer = clock.setTimer(() => exit(0), timeoutMs); // the input's socket timeout: EOF
    };
    /** Packet `index` of a pass arrives. */
    const packet = (index) => {
      if (quitAsked && !flowing) { exit(0); return; } // "q" waited for this packet
      flowing = true;
      clock.clearTimer(silenceTimer);
      const ptsUs = index * frameMs * 1000;
      if (ptsUs >= limitUs) { exit(0); return; } // -t: the output is complete
      lastDtsUs = lastDtsUs === null || ptsUs > lastDtsUs ? ptsUs : lastDtsUs + TICK_US;
      maxOutUs = Math.max(maxOutUs, lastDtsUs);
      frames += 1;
      state.written.push({ pass: state.passes, index });
      if (quitAsked) { exit(0); return; }
      if (index + 1 < perPass) { frameTimer = clock.setTimer(() => packet(index + 1), frameMs); return; }
      silent();
      if (restarts) frameTimer = clock.setTimer(() => { state.passes += 1; packet(0); }, gapMs);
    };
    child.stdin = {
      write: (data) => {
        state.stdin.push(String(data));
        if (String(data) === 'q' && state.exitedAt === null) {
          quitAsked = true;
          if (flowing) exit(0);
        }
      },
      on() {},
    };
    child.kill = (signal) => { child.killedWith = signal; exit(null); };
    reportTimer = clock.setTimer(report, REPORT_MS);
    silent();
    frameTimer = clock.setTimer(() => packet(0), startMs);
    return child;
  }

  const spawnFn = (bin, args) => {
    if (args.includes('-version')) {
      const child = new EventEmitter();
      setImmediate(() => child.emit('exit', 0));
      return child;
    }
    return run(args);
  };
  return { spawnFn, runs, perPass };
}
