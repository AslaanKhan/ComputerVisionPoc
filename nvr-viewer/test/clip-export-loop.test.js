// A Hikvision recording export of exactly N seconds looped: at the end of the playback go2rtc
// opened the source again (the recorder played the same range once more), ffmpeg's -t N never
// ended it, and the export ran to its wall limit with the recording repeated in the file.
// These runs use a fake ffmpeg whose source restarts like that (helpers/restarting-source.js) on
// a simulated clock; nothing starts a real process or reaches a recorder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createMp4Jobs } from '../src/clips/mp4-jobs.js';
import { exportWallLimitMs, recordingInputArgs } from '../src/clips/clip-sources.js';
import { END_IDLE_MS } from '../src/clips/export-watch.js';
import { restartingSource, simClock } from './helpers/restarting-source.js';

const NVR_ID = '1a2b3c4d';
const PLAY_NAME = `nvr_${NVR_ID}_pb_3_1766311200_abcdef`;
const START_MS = 1_500;

async function exportRun({ secs = 20, watchEnd = true, ...source } = {}) {
  const clock = simClock();
  const fake = restartingSource({ clock, secs, startMs: START_MS, ...source });
  const dir = await mkdtemp(path.join(tmpdir(), 'nvr-export-loop-'));
  const infos = [];
  const jobs = createMp4Jobs({
    dir, ffmpegBin: 'ffmpeg-test', spawnFn: fake.spawnFn, logger: { warn() {}, info: (m) => infos.push(m) },
    setTimer: clock.setTimer, clearTimer: clock.clearTimer, now: clock.now,
    statfsFn: async () => ({ bavail: 1e9, bsize: 4096 }),
  });
  let closed = 0;
  const clip = await jobs.start({
    kind: 'rec', nvrId: NVR_ID, source: 3, stamp: '20261221T100000', inputArgs: recordingInputArgs(PLAY_NAME),
    maxSecs: secs, wallLimitMs: exportWallLimitMs(secs), onEnd: () => { closed += 1; }, watchEnd,
  });
  const run = fake.runs[0];
  /** Moves the clock on in small steps until ffmpeg has ended, at most `limitMs`. */
  const runUntilExit = async (limitMs) => {
    for (let t = 0; t < limitMs && run.exitedAt === null; t += 40) clock.advance(40);
  };
  /** Waits (in real time) for the job to settle after ffmpeg ended. */
  const settled = async () => {
    for (let i = 0; i < 200; i += 1) {
      const now = await jobs.status(clip.id);
      if (now && now.state !== 'recording' && now.state !== 'stopping') return now;
      await new Promise((r) => setTimeout(r, 5));
    }
    throw new Error('the job did not end');
  };
  return { clock, fake, run, jobs, clip, dir, infos, runUntilExit, settled, closed: () => closed };
}

const passesOf = (written) => [...new Set(written.map((w) => w.pass))];

test('the loop, as it was: a 20 s export without the end watch runs to its wall limit and saves the recording again and again', async () => {
  const { run, runUntilExit, settled } = await exportRun({ secs: 20, watchEnd: false });
  await runUntilExit(120_000);
  const done = await settled();
  // Only the wall limit (2 x 20 s + 60 s) stopped it; "q" then waited for the next packet (~102 s, as seen).
  assert.ok(run.exitedAt >= exportWallLimitMs(20) && run.exitedAt <= exportWallLimitMs(20) + 5_000, `ended at ${run.exitedAt} ms`);
  assert.ok(passesOf(run.written).length >= 4, 'the same 20 s were saved several times');
  assert.equal(done.state, 'done', 'and it was kept as if it were fine');
  assert.ok(!run.args.includes('-progress'), 'nothing watched the media time');
});

test('a 20 s export is saved once and ends a few seconds after the recording, before the source plays again', async () => {
  const { run, runUntilExit, settled, dir, clip, infos, closed, fake } = await exportRun({ secs: 20, gapMs: 5_000 });
  assert.deepEqual(run.args.slice(run.args.indexOf('-progress'), run.args.indexOf('-progress') + 4), ['-progress', 'pipe:1', '-stats_period', '0.25']);
  await runUntilExit(120_000);
  const done = await settled();
  assert.equal(done.state, 'done');
  assert.deepEqual(passesOf(run.written), [0], 'not one repeated frame');
  assert.equal(run.written.length, fake.perPass, 'every frame of the recording, once');
  const lastFrameAt = START_MS + (fake.perPass - 1) * 40;
  assert.deepEqual(run.stdin, ['q'], 'asked to finish the file, not killed');
  assert.equal(run.child.killedWith, undefined);
  assert.ok(run.exitedAt <= lastFrameAt + 5_000 + 40, `ended at ${run.exitedAt} ms: when the source's next packet came`);
  assert.ok(run.exitedAt < exportWallLimitMs(20) / 3);
  assert.deepEqual(await readdir(dir), [`${clip.id}.mp4`]);
  assert.equal(closed(), 1, 'the play stream is closed once');
  assert.ok(infos.some((m) => /the source ended/.test(m)));
});

test('a source that plays again at once: the restart is seen from the media time and the export ends there', async () => {
  const { run, runUntilExit, settled, fake, infos } = await exportRun({ secs: 20, gapMs: 40 });
  await runUntilExit(120_000);
  const done = await settled();
  assert.equal(done.state, 'done');
  const first = run.written.filter((w) => w.pass === 0);
  const repeated = run.written.filter((w) => w.pass > 0);
  assert.equal(first.length, fake.perPass, 'the whole recording');
  assert.ok(repeated.length <= 8, `at most a report's worth of the restart is in the file (${repeated.length} frames, all squeezed at the end)`);
  assert.ok(run.exitedAt < START_MS + 20_000 + 500, `ended at ${run.exitedAt} ms`);
  assert.ok(infos.some((m) => /started over/.test(m)));
});

test('a long export ends the same way (5 minutes, the recorder takes 8 s to play it again)', async () => {
  const { run, runUntilExit, settled, fake } = await exportRun({ secs: 300, gapMs: 8_000 });
  await runUntilExit(400_000);
  assert.equal((await settled()).state, 'done');
  assert.deepEqual(passesOf(run.written), [0]);
  assert.equal(run.written.length, fake.perPass);
  assert.ok(run.exitedAt <= START_MS + 300_000 + 8_000);
});

test('CP Plus (no second play: the download answers 410): the file is finished when the input gives up, not killed', async () => {
  const { run, runUntilExit, settled, fake } = await exportRun({ secs: 20, restarts: false, timeoutMs: 30_000 });
  await runUntilExit(120_000);
  const done = await settled();
  assert.equal(done.state, 'done', 'kept: ffmpeg ended cleanly');
  assert.equal(run.child.killedWith, undefined, 'the grace after "q" outlasts the input\'s 30 s timeout');
  assert.deepEqual(run.stdin, ['q']);
  assert.equal(run.written.length, fake.perPass);
  assert.ok(run.exitedAt <= START_MS + 20_000 + 30_000);
});

test('a short export (3 s) is not cut before its end', async () => {
  const { run, runUntilExit, settled, fake } = await exportRun({ secs: 3, gapMs: 5_000 });
  await runUntilExit(60_000);
  assert.equal((await settled()).state, 'done');
  assert.equal(run.written.length, fake.perPass);
  assert.deepEqual(passesOf(run.written), [0]);
});

test('Stop pressed while the end watch already finishes the file: one "q", the file is kept', async () => {
  const { clock, run, jobs, clip, settled } = await exportRun({ secs: 20, gapMs: 5_000 });
  clock.advance(START_MS + 20_000 + END_IDLE_MS);
  assert.equal((await jobs.status(clip.id)).state, 'stopping');
  const stopping = jobs.stop(clip.id);
  clock.advance(5_000);
  const done = await stopping;
  assert.equal(done.state, 'done');
  assert.deepEqual(run.stdin, ['q']);
  assert.equal((await settled()).state, 'done');
});
