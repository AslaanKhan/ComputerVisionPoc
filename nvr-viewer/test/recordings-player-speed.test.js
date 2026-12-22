// The Recordings player's position when the speed changes (public/js/recordings/player.js): it
// follows the video actually played, not the moment the speed button was pressed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeElement, installFakeDom } from './helpers/fake-dom.js';
import { createPlayer, positionIn, withSpeedAt } from '../public/js/recordings/player.js';

const S = 1_766_311_200; // 2026-12-21T10:00:00 as clock seconds
const flush = () => new Promise((r) => setImmediate(r));

test('the position counts each stretch of video at the speed it was sent at', () => {
  const spans = [{ at: 0, pos: S, rate: 1 }];
  assert.equal(positionIn(spans, 4), S + 4);
  const fast = withSpeedAt(spans, 7, 8);
  assert.deepEqual(fast, [{ at: 0, pos: S, rate: 1 }, { at: 7, pos: S + 7, rate: 8 }]);
  assert.equal(positionIn(fast, 6), S + 6, 'buffered video from before the change plays at 1x');
  assert.equal(positionIn(fast, 8), S + 15, 'after it, 1 s of video is 8 s of recording');
  const slow = withSpeedAt(fast, 9, 0.5);
  assert.equal(positionIn(slow, 13), S + 7 + 16 + 2);
  assert.deepEqual(withSpeedAt(spans, 0, 4), [{ at: 0, pos: S, rate: 4 }], 'from the start: the first stretch changes');
  assert.equal(positionIn(fast, -1), S, 'never before the start');
});

/** A player on a fake page whose video's time the test moves. */
async function setup(t, { reply }) {
  const restore = installFakeDom();
  t.after(restore);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const video = { currentTime: 10, buffered: { length: 1, start: () => 10, end: () => 17 } };
  const stage = new FakeElement('div');
  const positions = [];
  const controls = [];
  const player = createPlayer(stage, {
    open: async () => ({ stream: 'rec_c0ffee01_1_x', controls: true }),
    close: async () => undefined,
    control: async (stream, change) => { controls.push(change); return reply(change); },
    onState: () => undefined,
    onPosition: (p) => positions.push(p),
  });
  player.play(S);
  await flush();
  const frame = stage.querySelector('iframe');
  frame.contentDocument = { querySelector: () => video };
  frame.dispatch('load', { target: frame });
  const at = async (time) => { video.currentTime = time; t.mock.timers.tick(500); await flush(); return player.position(); };
  return { player, at, controls, video };
}

test('at 8x the clock does not run ahead: video already buffered still counts at 1x', async (t) => {
  // The server says the new speed starts 7 s into the video (the rest was sent at 1x).
  const { player, at, controls } = await setup(t, { reply: () => ({ rate: 8, mediaSecs: 7 }) });
  assert.equal(await at(10), S);
  assert.equal(await at(14), S + 4);
  assert.equal(player.setSpeed(8), true);
  await flush();
  assert.deepEqual(controls, [{ speed: 8 }]);
  assert.equal(await at(16), S + 6, 'not S + 20, as counting from the button press gave');
  assert.equal(await at(17), S + 7);
  assert.equal(await at(19), S + 23);
  player.stop();
});

test('without the server\'s answer, the end of the buffered video is where the new speed starts', async (t) => {
  const { player, at } = await setup(t, { reply: () => { throw new Error('offline'); } });
  assert.equal(await at(12), S + 2);
  player.setSpeed(4);
  await flush();
  assert.equal(await at(16), S + 6, 'buffered up to 17 s, so 1x until then');
  assert.equal(await at(18), S + 7 + 4);
  player.stop();
});
