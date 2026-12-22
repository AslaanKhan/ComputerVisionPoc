// A lab page left in a background tab keeps its pace (timers kept by a worker), and the replay
// timeline's zoom shows the hours that have video.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackgroundTimers } from '../public/js/lab/bg-timers.js';
import { followFrames } from '../public/js/lab/follow-frames.js';
import { restingCenter, viewRange } from '../tools/lab/replay-time.js';

/** A fake timer worker: `fire(id)` plays the worker saying a timer is due. */
function fakeTimerWorker() {
  const w = { posted: [], onmessage: null, postMessage(m) { this.posted.push(m); }, fire(id) { this.onmessage({ data: id }); } };
  return w;
}

test('background timers: set, fired and cleared through the worker', () => {
  const w = fakeTimerWorker();
  const timers = createBackgroundTimers({ makeWorker: () => w });
  assert.equal(timers.inWorker, true);
  let once = 0;
  let every = 0;
  const a = timers.setTimeout(() => { once += 1; }, 30);
  const b = timers.setInterval(() => { every += 1; }, 250);
  assert.deepEqual(w.posted, [{ type: 'once', id: a, ms: 30 }, { type: 'every', id: b, ms: 250 }]);
  w.fire(a); w.fire(a);
  w.fire(b); w.fire(b);
  assert.equal(once, 1, 'a one-off timer fires once');
  assert.equal(every, 2);
  timers.clearInterval(b);
  w.fire(b);
  assert.equal(every, 2);
  assert.deepEqual(w.posted.at(-1), { type: 'clear', id: b });
});

test('background timers: the page\'s own timers where no worker can be made', () => {
  const timers = createBackgroundTimers({ makeWorker: () => { throw new Error('no workers here'); } });
  assert.equal(timers.inWorker, false);
});

test('background timers: a worker that fails hands its timers to the page, with the time they had left', async () => {
  const w = fakeTimerWorker();
  let clock = 0;
  const timers = createBackgroundTimers({ makeWorker: () => w, now: () => clock });
  let fired = 0;
  timers.setTimeout(() => { fired += 1; }, 30);
  clock = 20;
  w.onerror({ preventDefault() {} }); // e.g. the worker script could not load
  assert.equal(timers.inWorker, false);
  await new Promise((r) => { setTimeout(r, 40); });
  assert.equal(fired, 1, 'fired on the page instead (after the 10 ms it had left)');
  let ticks = 0;
  const id = timers.setInterval(() => { ticks += 1; }, 5);
  await new Promise((r) => { setTimeout(r, 30); });
  timers.clearInterval(id);
  assert.ok(ticks >= 2);
});

test('followFrames polls a hidden page on the worker timer, only when the video moved', () => {
  globalThis.document = { hidden: true };
  try {
    const w = fakeTimerWorker();
    const timers = createBackgroundTimers({ makeWorker: () => w });
    const video = { currentTime: 1, requestVideoFrameCallback: () => 1, cancelVideoFrameCallback: () => {} };
    const calls = [];
    const stop = followFrames(video, (now) => calls.push(now), { whenHidden: 'poll', timers });
    const poll = w.posted.find((m) => m.type === 'every');
    assert.equal(poll.ms, 250, 'four times a second');
    w.fire(poll.id);
    w.fire(poll.id); // same frame: not again
    video.currentTime = 1.25;
    w.fire(poll.id);
    assert.equal(calls.length, 2);
    stop();
    assert.deepEqual(w.posted.at(-1), { type: 'clear', id: poll.id });
  } finally {
    delete globalThis.document;
  }
});

test('replay zoom with nothing playing starts at the day\'s first recording, not at midnight', () => {
  const day = new Date(2026, 11, 21).getTime();
  const recs = [{ startedAt: day + 10.5 * 3600_000, endedAt: day + 13 * 3600_000 }];
  const center = restingCenter(recs, day, 120);
  const v = viewRange(day, 120, center);
  assert.equal(v.from, day + 10.5 * 3600_000);
  assert.equal(v.to - v.from, 120 * 60_000);
  assert.equal(restingCenter([], day, 120), null);
  assert.deepEqual(viewRange(day, 120, null), { from: day, to: day + 120 * 60_000 }, 'no video: from midnight, as before');
  const early = [{ startedAt: day - 3600_000, endedAt: day + 3600_000 }]; // began the evening before
  assert.equal(viewRange(day, 20, restingCenter(early, day, 20)).from, day);
});
