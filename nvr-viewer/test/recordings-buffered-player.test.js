// The page's own recordings player (public/js/recordings/{video-feed,mp4-codecs,buffered-player,
// recording-player}.js): what is here and what is missing, what the browser is told the video is, and
// when the server is asked. The <video> and its feed are fakes; browsers were tried by hand.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { box, initSegment } from './helpers/fmp4-samples.js';
import { UnplayableError, aheadSecs, isGap, nextStretch, playsUntil, secondsAfter, wholeUntil } from '../public/js/recordings/video-feed.js';
import { readCodecs } from '../public/js/recordings/mp4-codecs.js';
import { createBufferedPlayer } from '../public/js/recordings/buffered-player.js';
import { createRecordingPlayer } from '../public/js/recordings/recording-player.js';

const S = 1_766_311_200;

test('what is here: up to a hole, over one where nothing was recorded, not over one that is missing', () => {
  const ranges = [[0, 10], [10.1, 20], [50, 60]];
  assert.equal(playsUntil(ranges, 5), 20);
  assert.equal(playsUntil(ranges, 30), 30);
  assert.equal(nextStretch(ranges, 20), 50);
  assert.equal(secondsAfter(ranges, 15), 15);
  const oneAnswer = [{ from: 0, to: 55 }];
  const twoAnswers = [{ from: 0, to: 19 }, { from: 50, to: 55 }];
  assert.equal(isGap(oneAnswer, 20, 50), true);
  assert.equal(isGap(twoAnswers, 20, 50), false);
  assert.equal(wholeUntil(ranges, oneAnswer, 5), 60);
  assert.equal(wholeUntil(ranges, twoAnswers, 5), 20);
  assert.equal(wholeUntil(ranges, [{ from: 0, to: 19 }, { from: 20, to: 55 }], 5), 60, 'an answer that went on from the last one');
  assert.ok(aheadSecs(8) > aheadSecs(1) && aheadSecs(0.125) === aheadSecs(1));
});

/** An init segment with a sample entry of `type` holding `config`, and sound when asked. */
function initWith(type, config, { sound = false } = {}) {
  const stsd = (entry) => box('stsd', Buffer.from([0, 0, 0, 0, 0, 0, 0, 1]), entry);
  const trak = (entry) => box('trak', box('mdia', box('minf', box('stbl', stsd(entry)))));
  return Buffer.concat([box('ftyp', Buffer.from('iso5')), box('moov', trak(box(type, Buffer.alloc(78), config)),
    ...(sound ? [trak(box('mp4a', Buffer.alloc(28), box('esds', Buffer.alloc(4))))] : []))]);
}

test('the browser is told exactly what the video is, H.264 and H.265, with sound or not', () => {
  const avc = readCodecs(initWith('avc1', box('avcC', Buffer.from([1, 0x64, 0, 0x28, 0xff]))));
  assert.equal(avc.mime, 'video/mp4; codecs="avc1.640028"');
  assert.equal(avc.hasSound, false);
  // Main profile, compatibility 0x60000000, level 5.1 (153), one constraint byte.
  const hvcC = box('hvcC', Buffer.from([1, 1, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 153, 0xf0]));
  const given = initWith('hev1', hvcC, { sound: true });
  const hevc = readCodecs(given);
  assert.equal(hevc.mime, 'video/mp4; codecs="hvc1.1.6.L153.B0,mp4a.40.2"');
  assert.ok(Buffer.from(hevc.init).includes('hvc1') && !Buffer.from(hevc.init).includes('hev1'), 'named as an iPhone takes it');
  assert.ok(given.includes('hev1'), 'what was given is left as it was');
  assert.equal(readCodecs(initSegment()), null, 'nothing it knows');
});

/** A player with a fake feed; `world` says what is here and what was asked. */
function setup(t, { onward = (s) => (s < S + 3600 ? s : null), landing } = {}) {
  t.after(installFakeDom());
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1_000_000 });
  const world = { asked: [], ranges: [], coming: false, feeds: 0, halted: 0, gap: null, states: [], left: 0, sound: [], unplayable: [] };
  const base = S - 86_400;
  const stage = new FakeElement('div');
  const player = createBufferedPlayer(stage, {
    open: async () => undefined, onward, landing,
    onUnplayable: (from) => world.unplayable.push(from), onLeave: () => { world.left += 1; }, onSound: (has) => world.sound.push(has),
    onState: (s, m) => world.states.push(m ? `${s}: ${m}` : s), onPosition: (p) => { world.position = p; },
    feedOf: (video, on) => {
      world.feeds += 1; world.on = on; world.video = video;
      Object.assign(video, { currentTime: 0, readyState: 4, paused: true, seeking: false, play: async () => { video.paused = false; }, pause: () => { video.paused = true; } });
      const until = () => playsUntil(world.ranges, video.currentTime);
      return {
        start: (secs) => { world.asked.push(secs - S); world.coming = true; }, halt: () => { world.halted += 1; world.coming = false; },
        isComing: () => world.coming, isComingFrom: () => world.coming, reaches: () => true, toMedia: (s) => s - base, toClock: (x) => x + base,
        has: (s) => playsUntil(world.ranges, s - base) - (s - base) > 0.25, ahead: () => until() - video.currentTime,
        aheadTo: (edge) => edge - base - video.currentTime, edge: () => until() + base, overGap: () => world.gap, trim: async () => undefined, close: () => { world.closed = true; },
      };
    },
  });
  /** The server's answer reaches from..to (seconds after S). */
  world.arrives = (from, to) => { world.ranges = [[from + 86_400, to + 86_400]]; world.on.onStart(S + from, { hasSound: false }); };
  world.runs = (secs) => { for (let i = 0; i < secs * 4; i += 1) { if (!world.video.paused && playsUntil(world.ranges, world.video.currentTime) > world.video.currentTime + 0.25) world.video.currentTime += 0.25 * world.video.playbackRate; t.mock.timers.tick(250); } };
  return { player, world };
}

test('it plays from the moment asked, and skips inside what is here ask nobody', (t) => {
  const { player, world } = setup(t);
  player.play(S + 100);
  assert.deepEqual(world.states, ['starting']);
  world.arrives(98, 160);
  world.runs(2);
  assert.equal(world.position, S + 102);
  assert.equal(world.states.at(-1), 'playing');
  player.jump(30);
  assert.equal(player.position(), S + 132);
  player.jump(-30);
  world.runs(1);
  assert.equal(player.position(), S + 103);
  assert.deepEqual(world.asked, [100]);
});

test('quick skips to a moment that is not here become one request', (t) => {
  const { player, world } = setup(t);
  player.play(S); world.arrives(0, 40); world.runs(1);
  player.jump(300); player.jump(300); player.jump(300);
  assert.equal(player.position(), S + 901);
  t.mock.timers.tick(300);
  assert.deepEqual(world.asked, [0, 901]);
  assert.equal(world.states.at(-1), 'starting');
  assert.equal(world.left, 1, 'the last picture stays meanwhile');
});

test('speed and pause are the video\'s own; a long pause stops bringing more in', (t) => {
  const { player, world } = setup(t);
  player.setSpeed(4);
  player.play(S); world.arrives(0, 400);
  assert.equal(world.video.playbackRate, 4);
  world.runs(2);
  assert.equal(world.position, S + 8);
  player.pause();
  assert.equal(player.isPaused(), true);
  assert.equal(world.states.at(-1), 'paused');
  world.runs(5);
  assert.equal(world.position, S + 8);
  assert.equal(world.halted, 0);
  world.runs(60);
  assert.ok(world.halted > 0);
  player.resume();
  world.runs(1);
  assert.equal(world.states.at(-1), 'playing');
});

test('when what is here runs low the rest is asked for once; at the end it says so', (t) => {
  const { player, world } = setup(t, { onward: (s) => (s < S + 60 ? s : null) });
  player.play(S); world.arrives(0, 30); world.coming = false;
  world.runs(10); assert.deepEqual(world.asked, [0]);
  world.runs(8); assert.deepEqual(world.asked, [0, 30], 'from where it ended: nothing is lost in between');
  world.ranges = [[86_400, 86_460]]; world.coming = false;
  world.runs(50);
  assert.deepEqual(world.asked, [0, 30]);
  assert.equal(world.states.at(-1), 'ended');
  assert.equal(player.isActive(), false);
  assert.ok(player.position() >= S + 59);
});

test('a time without recording is stepped over', (t) => {
  const { player, world } = setup(t);
  player.play(S); world.arrives(0, 5); world.runs(4);
  world.gap = 86_400 + 120; world.ranges = [[86_400, 86_405], [86_520, 86_600]];
  world.runs(2);
  world.gap = null;
  assert.ok(player.position() >= S + 120, String(player.position() - S));
});

test('a broken connection is tried again; the recorder\'s own answer is passed on', (t) => {
  const { player, world } = setup(t);
  player.play(S); world.arrives(0, 30); world.runs(1);
  world.coming = false; world.on.onError(new TypeError('network error'));
  world.runs(20);
  assert.deepEqual(world.asked, [0, 30]);
  assert.ok(!world.states.some((s) => s.startsWith('error')));
  player.play(S + 2000);
  world.on.onError(Object.assign(new Error('Nothing was recorded on this camera from that moment.'), { code: 'NOT_FOUND' }));
  assert.equal(world.states.at(-1), 'error: Nothing was recorded on this camera from that moment.');
});

test('no answer at all is given up on, after saying it is slow', (t) => {
  const { player, world } = setup(t);
  player.play(S);
  world.runs(21); assert.equal(world.states.at(-1), 'slow');
  world.runs(25); assert.match(world.states.at(-1), /^error: The recorder didn't send/);
});

test('stopped, it forgets the moment; a video it cannot play is handed on', (t) => {
  const { player, world } = setup(t);
  player.play(S); world.arrives(0, 30);
  player.stop();
  assert.equal(player.position(), null);
  assert.equal(world.states.at(-1), 'idle');
  player.play(S + 7);
  world.on.onError(new UnplayableError('hvc1'));
  assert.deepEqual(world.unplayable, [S + 7]);
});

test('which player: kept recordings, then converted ones, then straight from the recorder', () => {
  const made = {};
  const fake = (name) => (_stage, deps) => {
    made[name] = { deps, plays: [], stops: 0 };
    let rate = 1;
    return { play: (s) => made[name].plays.push(s), stop: () => { made[name].stops += 1; }, setSpeed: (r) => { rate = r; }, speed: () => rate, isMuted: () => false };
  };
  let isBuffered = true; let camera = 'a:1'; const opened = []; let kinds = 0;
  const player = createRecordingPlayer({}, {
    openVideo: (from, _signal, isConverted) => opened.push([from, isConverted]), isBuffered: () => isBuffered, cameraKey: () => camera,
    onKind: () => { kinds += 1; }, onward: () => null, onSound: () => undefined,
  }, { makeBuffered: fake('own'), makeDirect: fake('direct'), isSupported: true });
  player.setSpeed(4);
  player.play(10);
  assert.deepEqual(made.own.plays, [10]);
  assert.equal(player.speed(), 4, 'the speed goes along');
  made.own.deps.open(10); made.own.deps.onUnplayable(10); made.own.deps.open(10);
  assert.deepEqual(opened, [[10, false], [10, true]]);
  assert.equal(kinds, 0);
  made.own.deps.onUnplayable(10);
  assert.deepEqual(made.direct.plays, [10]);
  assert.equal(kinds, 1);
  assert.equal(player.usesBuffer(), false);
  camera = 'a:2';
  player.play(20);
  assert.deepEqual(made.own.plays, [10, 10, 20], 'another camera is tried afresh');
  isBuffered = false;
  player.play(30);
  assert.deepEqual(made.direct.plays, [10, 30]);
});
