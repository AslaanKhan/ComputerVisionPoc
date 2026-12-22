// The end watch of an export (src/clips/export-watch.js) on ffmpeg -progress text shaped like
// what ffmpeg 5.1 printed while saving from go2rtc a playback that started over.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { END_IDLE_MS, createExportWatch } from '../src/clips/export-watch.js';
import { simClock } from './helpers/restarting-source.js';

function watching(maxSecs) {
  const clock = simClock();
  const over = [];
  const watch = createExportWatch({ maxSecs, onOver: (r) => over.push(r), setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  const report = (frame, outUs, end = false) => watch.feed(
    `frame=${frame}\nfps=25.00\nstream_0_0_q=-1.0\nbitrate=N/A\ntotal_size=1\nout_time_us=${outUs}\nout_time_ms=${outUs}\n`
    + `out_time=00:00:00.000000\ndup_frames=0\ndrop_frames=0\nspeed=1x\nprogress=${end ? 'end' : 'continue'}\n`,
  );
  return { clock, over, watch, report };
}

/** One report every 0.5 s at 25 fps from the first frame, as from the real run. */
function playFirstPass(report, secs) {
  report(1, -79989);
  for (let f = 13; f <= secs * 25; f += 13) report(f, (f - 1) * 40_000);
}

test('frames that keep coming while the media time stands still: the source started over', () => {
  const { over, report } = watching(20);
  playFirstPass(report, 20);
  assert.deepEqual(over, []);
  // Recorded from ffmpeg 5.1: frame=258 out_time_us=9840089, frame=271 out_time_us=9840233, ...
  report(507, 19_840_089);
  report(520, 19_840_233);
  assert.deepEqual(over, ['restarted']);
  report(533, 19_840_378);
  assert.deepEqual(over, ['restarted'], 'said once');
});

test('close to the end and no frame for a while: the recording is over', () => {
  const { clock, over, report } = watching(20);
  playFirstPass(report, 20);
  clock.advance(END_IDLE_MS - 1);
  assert.deepEqual(over, []);
  clock.advance(1);
  assert.deepEqual(over, ['ended']);
});

test('a pause far from the end is not the end (a slow recorder or network)', () => {
  const { clock, over, report } = watching(600);
  playFirstPass(report, 20);
  clock.advance(60_000);
  assert.deepEqual(over, []);
  report(600, 23_960_000);
  assert.deepEqual(over, [], 'frames came again with their times moving on');
});

test('ordinary reports never end it: a fast download, few frames per report, no time yet', () => {
  const { over, report, clock } = watching(300);
  report(0, 0);
  report(1, Number.NaN); // "N/A" before the first packet
  for (let f = 2, t = 0; f < 7500; f += 1 + (f % 3), t += 1) {
    report(f, f * 40_000); // up to 3 frames per report
    if (t % 50 === 0) clock.advance(100);
  }
  for (let f = 7500; f < 15000; f += 400) report(f, f * 40_000); // faster than real time
  assert.deepEqual(over, []);
});

test('reports cut anywhere by the pipe are read the same', () => {
  const { over, watch } = watching(20);
  const text = ['frame=1', 'out_time_us=0', 'progress=continue', 'frame=40', 'out_time_us=1560000', 'progress=continue',
    'frame=60', 'out_time_us=1560010', 'progress=continue'].join('\r\n') + '\r\n';
  for (let i = 0; i < text.length; i += 3) watch.feed(Buffer.from(text.slice(i, i + 3)));
  assert.deepEqual(over, ['restarted']);
});

test('a download over before the first report: the final report still says how much the file holds', () => {
  // CP Plus sends a minute of recording in 0.1 s: ffmpeg's only report with frames is its last.
  const { over, report, watch } = watching(60);
  report(0, Number.NaN);
  report(1550, 63_240_000, true);
  assert.equal(watch.reachedSecs(), 63.24);
  assert.deepEqual(over, []);
});

test('the final report never lowers the time reached (a pass that went back)', () => {
  const { report, watch } = watching(20);
  playFirstPass(report, 20);
  const before = watch.reachedSecs();
  report(600, 1_000_000, true);
  assert.equal(watch.reachedSecs(), before);
});

test('nothing more is said after ffmpeg reports its end, or once closed', () => {
  const { clock, over, report, watch } = watching(20);
  playFirstPass(report, 20);
  report(501, 20_000_000, true);
  clock.advance(10_000);
  assert.deepEqual(over, []);
  watch.feed('frame=600\nout_time_us=1\nprogress=continue\n');
  assert.deepEqual(over, []);
});
