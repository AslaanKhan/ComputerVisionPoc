import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layoutSpans, playableFrom } from '../public/js/recordings/timeline.js';
import { playerUrl, positionAt, positionOf, redactToken } from '../public/js/recordings/player.js';
import { inBatches } from '../public/js/recordings/overview.js';
import { dateOf, dayStart, formatClock, parseClock, timeOfDay, today } from '../public/js/recordings/clock.js';

const DAY = dayStart('2026-12-21');

test('the page reads and writes recorder clock times like the server', () => {
  assert.equal(formatClock(parseClock('2026-12-21T10:15:30')), '2026-12-21T10:15:30');
  assert.equal(timeOfDay(DAY + 3661), '01:01:01');
  assert.equal(dateOf(DAY + 86400), '2026-12-22');
  assert.equal(dayStart('21/12/2026'), null);
  assert.equal(today(new Date(2026, 11, 5, 23, 59)), '2026-12-05');
});

test('recorded spans are laid out on a 24-hour bar, with short events still visible', () => {
  const spans = layoutSpans([
    { start: '2026-12-21T06:00:00', end: '2026-12-21T12:00:00', type: 'continuous' },
    { start: '2026-12-21T12:00:00', end: '2026-12-21T12:00:05', type: 'motion' },
    { start: '2026-12-20T23:00:00', end: '2026-12-21T01:00:00', type: 'continuous' },
    { start: 'garbage', end: 'garbage', type: 'continuous' },
  ], DAY);
  assert.equal(spans.length, 3);
  assert.equal(spans[0].left, 25);
  assert.equal(spans[0].width, 25);
  assert.equal(spans[1].width, 0.25, 'a 5-second event gets the minimum width');
  assert.equal(spans[2].left, 0, 'clipped to the day');
});

test('a picked moment plays from there, or from the next recording after a gap', () => {
  const spans = [{ start: DAY + 100, end: DAY + 200 }, { start: DAY + 500, end: DAY + 600 }];
  assert.equal(playableFrom(spans, DAY + 150), DAY + 150);
  assert.equal(playableFrom(spans, DAY + 300), DAY + 500);
  assert.equal(playableFrom(spans, DAY + 700), null);
});

test('playback position follows the video from its first frame; the player page is relative', () => {
  assert.equal(positionOf(DAY, null, 12), DAY);
  assert.equal(positionOf(DAY, 2.5, 32.9), DAY + 30);
  assert.equal(positionOf(DAY, 5, 1), DAY, 'never before the start');
  assert.equal(playerUrl('/media', 'nvr_0a1b2c3d_pb_5_1797811200_abc123'), 'media/stream.html?src=nvr_0a1b2c3d_pb_5_1797811200_abc123&mode=mse');
  assert.equal(playerUrl(undefined, 'a b'), 'media/stream.html?src=a%20b&mode=mse');
});

test('a steered session (CP Plus) moves through the recording at the speed asked of the recorder', () => {
  assert.equal(positionAt({ pos: DAY, time: null, rate: 1 }, 10), DAY, 'no frame yet');
  assert.equal(positionAt({ pos: DAY, time: 2, rate: 1 }, 12), DAY + 10);
  assert.equal(positionAt({ pos: DAY, time: 2, rate: 4 }, 12), DAY + 40, '4x: 10 s of video is 40 s of recording');
  assert.equal(positionAt({ pos: DAY + 100, time: 20, rate: 0.125 }, 36), DAY + 102, '1/8x');
  assert.equal(positionAt({ pos: DAY, time: 5, rate: 2 }, 1), DAY, 'never before the anchor');
  assert.equal(positionAt({ pos: DAY, time: 5, rate: 2 }, Number.NaN), DAY);
});

test('a player error never shows the gateway token', () => {
  assert.equal(redactToken('http://isup-gateway:8081/playback/J1/5?start=1&token=abc123secret: Server returned 429'),
    'http://isup-gateway:8081/playback/J1/5?start=1&token=***: Server returned 429');
  assert.equal(redactToken(undefined), '');
});

test('all cameras are searched a few at a time', () => {
  assert.deepEqual(inBatches([1, 2, 3, 4, 5, 6, 7, 8, 9], 4), [[1, 2, 3, 4], [5, 6, 7, 8], [9]]);
  assert.deepEqual(inBatches([], 4), []);
});
