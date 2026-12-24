// The full-screen recordings player: touch and mouse actions, the moving timeline's arithmetic, what
// it knows of each day, and the part to download (public/js/recordings/{gestures,strip-model,
// day-source,download-panel,held-picture,timeline}.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeDom } from './helpers/fake-dom.js';
import { createGestures, DOUBLE_TAP_MS, CHAIN_MS, HOLD_MS } from '../public/js/recordings/gestures.js';
import { datesBetween, eventBeside, offsetText, secsAt, tickStep, ticks, xOf, zoomedSpan, MIN_SPAN, MAX_SPAN } from '../public/js/recordings/strip-model.js';
import { createDaySource } from '../public/js/recordings/day-source.js';
import { boxSecs, checkRange, createDownloadPanel } from '../public/js/recordings/download-panel.js';
import { pictureName } from '../public/js/recordings/held-picture.js';
import { skipLanding } from '../public/js/recordings/timeline.js';
import { parseClock } from '../public/js/recordings/clock.js';

const S = parseClock('2026-12-21T10:00:00');
const flush = async () => { for (let i = 0; i < 8; i += 1) await new Promise((r) => setImmediate(r)); };

/** Gestures on a 1000 px wide picture, with a clock the test moves. */
function rig({ zoomed = false, full = true, playing = true } = {}) {
  const log = [];
  let time = 0;
  let timers = [];
  const note = (name) => (...args) => log.push(args.length ? [name, ...args] : [name]);
  const gestures = createGestures({
    onTap: note('tap'), onSkip: note('skip'), onDouble: note('double'), onScrubStart: note('scrubStart'), onScrub: note('scrub'),
    onScrubEnd: note('scrubEnd'), onPinch: note('pinch'), onPan: note('pan'), onHold: note('hold'), canHold: () => playing, canScrub: () => full, canPan: () => zoomed, canPinch: () => full,
  }, {
    now: () => time,
    setTimer: (fn, ms) => { const t = { fn, at: time + ms }; timers.push(t); return t; },
    clearTimer: (t) => { timers = timers.filter((x) => x !== t); },
  });
  const wait = (ms) => {
    time += ms;
    const due = timers.filter((t) => t.at <= time);
    timers = timers.filter((t) => t.at > time);
    due.forEach((t) => t.fn());
  };
  const point = (x, y = 100, id = 1, touch = true) => ({ id, x, y, width: 1000, touch });
  const tap = (x, touch = true) => { gestures.down(point(x, 100, 1, touch)); gestures.up({ id: 1 }); };
  return { gestures, log, wait, point, tap };
}

test('one tap acts once it is clear that no second one follows', () => {
  const { log, wait, tap } = rig();
  tap(500);
  assert.deepEqual(log, []);
  wait(DOUBLE_TAP_MS);
  assert.deepEqual(log, [['tap', { touch: true }]]);
});

test('a press held without moving is a hold until it is let go, and no tap', () => {
  const { gestures, log, wait, point } = rig();
  gestures.down(point(500)); wait(HOLD_MS); gestures.move(point(540)); gestures.up({ id: 1 }); wait(1000);
  assert.deepEqual(log, [['hold', true], ['hold', false]]);
  // Moved first: a swipe, however long it takes.
  gestures.down(point(500)); gestures.move(point(560)); wait(HOLD_MS); gestures.up({ id: 1 });
  assert.ok(!log.slice(2).some(([name]) => name === 'hold'));
  // A second finger, or the player closing, ends it.
  gestures.down(point(500)); wait(HOLD_MS); gestures.down(point(700, 100, 2));
  assert.deepEqual(log.at(-1), ['hold', false]);
  gestures.reset(); gestures.down(point(500)); wait(HOLD_MS); gestures.reset();
  assert.deepEqual(log.at(-1), ['hold', false]);
});

test('a hold does nothing while nothing plays: letting go is a tap', () => {
  const { gestures, log, wait, point } = rig({ playing: false });
  gestures.down(point(500)); wait(HOLD_MS); gestures.up({ id: 1 }); wait(DOUBLE_TAP_MS);
  assert.deepEqual(log, [['tap', { touch: true }]]);
});

test('a double tap on a side skips that way, and more taps there add up', () => {
  const { log, wait, tap } = rig();
  tap(900); wait(100); tap(900); wait(200); tap(920); wait(200); tap(910);
  assert.deepEqual(log, [['skip', 1], ['skip', 1], ['skip', 1]]);
  wait(CHAIN_MS + 1);
  tap(100); wait(100); tap(100);
  assert.deepEqual(log.at(-1), ['skip', -1]);
  wait(1000);
  assert.equal(log.length, 4, 'no single tap is left over');
});

test('a double tap in the middle is its own action', () => {
  const { log, wait, tap } = rig();
  tap(500, false); wait(100); tap(500, false); wait(1000);
  assert.deepEqual(log, [['double']]);
});

test('a sideways swipe slides through time; a small wobble is still a tap', () => {
  const { gestures, log, wait, point } = rig();
  gestures.down(point(500)); gestures.move(point(560)); gestures.move(point(700)); gestures.up({ id: 1 });
  assert.deepEqual(log, [['scrubStart'], ['scrub', 0.06], ['scrub', 0.2], ['scrubEnd', false]]);
  log.length = 0;
  gestures.down(point(500)); gestures.move(point(505)); gestures.up({ id: 1 }); wait(DOUBLE_TAP_MS);
  assert.deepEqual(log, [['tap', { touch: true }]]);
});

test('a swipe up or down, a mouse drag, and a swipe on the normal page do nothing', () => {
  for (const [options, moves] of [[{}, [[500, 100], [505, 300]]], [{ full: false }, [[500, 100], [700, 100]]]]) {
    const { gestures, log, wait, point } = rig(options);
    gestures.down(point(...moves[0])); gestures.move(point(...moves[1])); gestures.up({ id: 1 }); wait(1000);
    assert.deepEqual(log, []);
  }
  const { gestures, log, wait, point } = rig();
  gestures.down(point(500, 100, 1, false)); gestures.move(point(800, 100, 1, false)); gestures.up({ id: 1 }); wait(1000);
  assert.deepEqual(log, []);
});

test('two fingers zoom, and the finger left over does nothing', () => {
  const { gestures, log, wait, point } = rig();
  gestures.down(point(400)); gestures.down(point(600, 100, 2));
  gestures.move(point(800, 100, 2));
  assert.deepEqual(log[0], ['pinch', 2, { x: 600, y: 100 }]);
  gestures.up({ id: 2 });
  const before = log.length;
  gestures.move(point(100)); gestures.up({ id: 1 }); wait(1000);
  assert.equal(log.length, before);
});

test('a second finger, or the browser taking over, cancels a slide', () => {
  const { gestures, log, point } = rig();
  gestures.down(point(500)); gestures.move(point(700)); gestures.down(point(300, 100, 2));
  assert.deepEqual(log.at(-1), ['scrubEnd', true]);
  gestures.reset();
  gestures.down(point(500)); gestures.move(point(700)); gestures.up({ id: 1 }, true);
  assert.deepEqual(log.at(-1), ['scrubEnd', true]);
});

test('a zoomed picture is dragged instead of sliding through time', () => {
  const { gestures, log, point } = rig({ zoomed: true });
  gestures.down(point(500)); gestures.move(point(520)); gestures.move(point(530, 105)); gestures.up({ id: 1 });
  assert.deepEqual(log, [['pan', 20, 0], ['pan', 10, 5]]);
});

test('the strip keeps the moment being played in the middle', () => {
  const view = { centre: S, span: 3600, width: 1000 };
  assert.equal(xOf(view, S), 500);
  assert.equal(xOf(view, S + 1800), 1000);
  assert.equal(secsAt(view, 250), S - 900);
  assert.equal(secsAt(view, xOf(view, S + 77)), S + 77);
});

test('the strip zooms between two minutes and a day, with labels that do not collide', () => {
  assert.equal(zoomedSpan(3600, 2), 1800);
  assert.equal(zoomedSpan(150, 10), MIN_SPAN);
  assert.equal(zoomedSpan(MAX_SPAN, 0.5), MAX_SPAN);
  for (const width of [320, 1000, 2560]) {
    for (const span of [MIN_SPAN, 900, 3600, MAX_SPAN]) {
      const step = tickStep(span, width);
      assert.ok((step / span) * width >= 70, `${span} s on ${width} px`);
      const shown = ticks({ centre: S, span, width });
      assert.ok(shown.length >= 1 && shown.every((t) => t % step === 0));
    }
  }
});

test('the strip knows which days it shows, across midnight', () => {
  const midnight = parseClock('2026-12-21T00:00:00');
  assert.deepEqual(datesBetween(midnight - 60, midnight + 60), ['2026-12-20', '2026-12-21']);
  assert.deepEqual(datesBetween(S, S + 60), ['2026-12-21']);
});

test('next and previous event skip the one being watched', () => {
  const events = [{ start: S + 100 }, { start: S }, { start: S - 100 }];
  assert.equal(eventBeside(events, S, 1).start, S + 100);
  assert.equal(eventBeside(events, S, -1).start, S - 100);
  assert.equal(eventBeside(events, S + 100, 1), null);
  assert.equal(offsetText(45), '+0:45');
  assert.equal(offsetText(-3725), '−1:02:05');
});

test('a skip into a gap goes on over it, the way the person was going', () => {
  const spans = [{ start: S, end: S + 100 }, { start: S + 500, end: S + 900 }];
  assert.equal(skipLanding(spans, S + 50, 15), S + 50);
  assert.equal(skipLanding(spans, S + 110, 15), S + 500);
  assert.equal(skipLanding(spans, S + 490, -15), S + 85, 'not back to where the skip began');
  assert.equal(skipLanding(spans, S + 950, 15), S + 950, 'nothing later: the moment itself');
  assert.equal(skipLanding([], S, 15), S);
});

test('each day is read once; a failed one again later, today again after a minute, the future never', async () => {
  let time = 0;
  const reads = [];
  let fail = true;
  const source = createDaySource({
    readSegments: async (d) => { reads.push(d); if (d === '2026-12-20' && fail) throw new Error('offline'); return [{ start: `${d}T10:00:00`, end: `${d}T11:00:00`, type: 'continuous' }]; },
    readEvents: async () => { throw new Error('no log'); }, readBookmarks: async () => [{ start: S, end: null }],
    onChange: () => undefined, now: () => time, today: () => '2026-12-21',
  });
  const days = ['2026-12-20', '2026-12-21', '2026-12-22'];
  source.want(days); source.want(days);
  await flush();
  assert.deepEqual(reads, ['2026-12-20', '2026-12-21']);
  assert.equal(source.day('2026-12-21').spans[0].start, S);
  assert.equal(source.day('2026-12-21').bookmarks.length, 1, 'marks show even when the log fails');
  fail = false; time = 31_000;
  source.want(days); await flush();
  assert.deepEqual(reads.slice(2), ['2026-12-20']);
  time = 61_000;
  source.want(days); await flush();
  assert.deepEqual(reads.slice(3), ['2026-12-21']);
  source.clear();
  assert.equal(source.around(S).spans.length, 0, 'another camera starts with nothing');
});

test('an answer for the camera before is not shown for the next one', async () => {
  let release;
  const source = createDaySource({
    readSegments: () => new Promise((r) => { release = r; }), readEvents: async () => [], readBookmarks: async () => [],
    onChange: () => undefined, today: () => '2026-12-21',
  });
  source.want(['2026-12-21']);
  const old = release;
  source.clear();
  source.want(['2026-12-21']);
  old([{ start: '2026-12-21T10:00:00', end: '2026-12-21T11:00:00', type: 'continuous' }]);
  await flush();
  assert.equal(source.day('2026-12-21').spans.length, 0);
});

test('the part to download is checked before the recorder is asked', () => {
  const limit = S + 7200;
  assert.deepEqual(checkRange(S, S + 90, { limit }), { ok: true, secs: 90 });
  assert.match(checkRange(null, S, { limit }).reason, /Enter/);
  assert.match(checkRange(S, S, { limit }).reason, /after the start/);
  assert.match(checkRange(S, S + 1801, { limit }).reason, /30 minutes/);
  assert.match(checkRange(S, limit + 1, { limit }).reason, /not been recorded/);
  assert.equal(boxSecs('2026-12-21T10:00'), S);
  assert.equal(boxSecs('2026-12-21T10:00:00.000'), S);
  assert.equal(boxSecs(''), null);
  assert.equal(pictureName('Main gate / 2', S), 'Main-gate-2-2026-12-21-10-00-00.jpg');
});

test('a download asks for the marked part, follows it and hands over the file', async (t) => {
  t.after(installFakeDom());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const asked = [];
  const downloads = [];
  const said = [];
  const states = [{ state: 'recording', kind: 'rec', receivedSecs: 20, maxSecs: 60 }, { state: 'done', kind: 'rec' }];
  const ranges = [];
  const panel = createDownloadPanel({
    camera: () => ({ nvrId: 'c0ffee01', cameraNo: 3 }), limit: () => S + 7200, canDownload: () => true,
    onRange: (r) => ranges.push(r), onSaved: () => undefined, say: (text) => said.push(text),
    api: { startExport: async (...a) => { asked.push(a); return { id: 'rec_x' }; }, status: async () => states.shift() }, download: (id) => downloads.push(id),
  });
  panel.open(S);
  assert.deepEqual(ranges.at(-1), { from: S, to: S + 60 });
  panel.setRange({ from: S, to: S + 4000 });
  assert.deepEqual(ranges.at(-1), { from: S + 2200, to: S + 4000 }, 'kept to 30 minutes from the end that moved');
  panel.setRange({ from: S, to: S + 60 });
  panel.element.querySelector('button.rec-full-go').click();
  await flush();
  assert.deepEqual(asked, [['c0ffee01', 3, '2026-12-21T10:00:00', '2026-12-21T10:01:00']]);
  t.mock.timers.tick(2000); await flush();
  assert.deepEqual(downloads, []);
  t.mock.timers.tick(2000); await flush();
  assert.deepEqual(downloads, ['rec_x']);
  assert.deepEqual(said, ['Downloaded.']);
  panel.destroy();
});
