import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLiveStats, spread, validateLiveReport } from '../src/media/live-stats.js';

const clock = () => {
  let t = 1_000;
  return { now: () => t, advance: (ms) => { t += ms; } };
};
const capture = () => {
  const lines = [];
  return { lines, logger: { info: (m) => lines.push(m), warn: (m) => lines.push(m), error: (m) => lines.push(m) } };
};

test('times a start: go2rtc\'s answer, the codecs message and the first video segment', () => {
  const c = clock();
  const log = capture();
  const stats = createLiveStats({ now: c.now, logger: log.logger });
  const start = stats.begin('nvr_0a1b2c3d_102');
  c.advance(40); start.onStatus(101);
  c.advance(800); start.onFrame(1);
  c.advance(10); start.onFrame(2); // init segment
  assert.equal(start.done, false);
  c.advance(950); start.onFrame(2); // first media segment
  assert.equal(start.done, true);
  const [row] = stats.summary();
  assert.equal(row.stream, 'nvr_0a1b2c3d_102');
  assert.equal(row.starts, 1);
  assert.deepEqual(row.serverMs, { last: 1800, median: 1800, p90: 1800 });
  assert.equal(row.last.answerMs, 40);
  assert.equal(row.last.codecsMs, 840);
  assert.match(log.lines[0], /nvr_0a1b2c3d_102: first video after 1800 ms \(go2rtc answered after 40 ms, codecs after 840 ms\)/);
});

test('a start that ends before any video, or that go2rtc refuses, counts as failed', () => {
  const c = clock();
  const log = capture();
  const stats = createLiveStats({ now: c.now, logger: log.logger });
  const a = stats.begin('nvr_0a1b2c3d_101');
  a.onStatus(101); c.advance(3000); a.close();
  const b = stats.begin('nvr_0a1b2c3d_101');
  b.onStatus(404);
  b.close(); // closing after the refusal is not counted twice
  const [row] = stats.summary();
  assert.equal(row.starts, 0);
  assert.equal(row.failed, 2);
  assert.equal(row.serverMs, null);
  assert.match(log.lines.join('\n'), /no video after 3000 ms/);
});

test('warm starts are counted and said in the log', () => {
  const c = clock();
  const log = capture();
  const stats = createLiveStats({ now: c.now, logger: log.logger });
  const s = stats.begin('nvr_0a1b2c3d_102', { warm: true });
  s.onStatus(101); s.onFrame(1); s.onFrame(2); c.advance(300); s.onFrame(2);
  assert.equal(stats.summary()[0].warmStarts, 1);
  assert.match(log.lines[0], /kept warm/);
});

test('browser reports add the time to the first picture and the buffer delay', () => {
  const stats = createLiveStats({ now: () => 0, logger: capture().logger });
  stats.report('nvr_0a1b2c3d_102', { firstFrameMs: 2100 });
  stats.report('nvr_0a1b2c3d_102', { firstFrameMs: 1900, bufferMs: 800 });
  const [row] = stats.summary();
  assert.deepEqual(row.browserMs, { last: 1900, median: 2000, p90: 2100 });
  assert.deepEqual(row.bufferMs, { last: 800, median: 800, p90: 800 });
});

test('keeps only the latest samples per stream and a bounded number of streams', () => {
  const c = clock();
  const stats = createLiveStats({ now: c.now, logger: capture().logger, keep: 3, maxStreams: 2 });
  for (const ms of [100, 200, 300, 400]) stats.report('nvr_0a1b2c3d_102', { firstFrameMs: ms });
  assert.deepEqual(stats.summary()[0].browserMs, { last: 400, median: 300, p90: 400 });
  c.advance(1); stats.report('nvr_0a1b2c3d_202', { firstFrameMs: 1 });
  c.advance(1); stats.report('nvr_0a1b2c3d_302', { firstFrameMs: 1 });
  assert.deepEqual(stats.summary().map((r) => r.stream), ['nvr_0a1b2c3d_202', 'nvr_0a1b2c3d_302']);
});

test('spread gives last, median and 90th percentile', () => {
  assert.equal(spread([]), null);
  assert.deepEqual(spread([5, 1, 3, 2, 4]), { last: 4, median: 3, p90: 5 });
});

test('browser reports are checked: a known stream name and sane numbers only', () => {
  assert.deepEqual(validateLiveReport({ stream: 'nvr_0a1b2c3d_102', firstFrameMs: 1234.6 }).value,
    { stream: 'nvr_0a1b2c3d_102', firstFrameMs: 1235 });
  assert.deepEqual(validateLiveReport({ stream: 'nvr_0a1b2c3d_102', bufferMs: 300 }).value,
    { stream: 'nvr_0a1b2c3d_102', bufferMs: 300 });
  assert.ok(validateLiveReport({ stream: 'exec:calc', firstFrameMs: 1 }).error);
  assert.ok(validateLiveReport({ stream: 'nvr_0a1b2c3d_102' }).error, 'nothing to record');
  assert.ok(validateLiveReport({ stream: 'nvr_0a1b2c3d_102', firstFrameMs: -1 }).error);
  assert.ok(validateLiveReport({ stream: 'nvr_0a1b2c3d_102', firstFrameMs: 'x' }).error);
  assert.ok(validateLiveReport({ stream: 'nvr_0a1b2c3d_102', bufferMs: 10 * 60_000 }).error);
  assert.ok(validateLiveReport(null).error);
});
