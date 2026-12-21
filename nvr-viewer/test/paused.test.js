import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isPaused, pauseSummary, sanitizePaused, togglePaused, withAllPaused } from '../public/js/paused.js';

const camA = Object.freeze({ nvrId: '69ad3db5', cameraNo: 1 });
const camB = Object.freeze({ nvrId: '69ad3db5', cameraNo: 2 });
const camC = Object.freeze({ nvrId: 'e8e8f618', cameraNo: 13 });

test('sanitizePaused keeps only well-formed camera keys, once each', () => {
  // Arrange
  const raw = ['69ad3db5:1', '69ad3db5:1', 'nope', 42, null, 'E8E8F618:2', 'e8e8f618:13', 'e8e8f618:1234'];

  // Act
  const paused = sanitizePaused(raw);

  // Assert
  assert.deepEqual(paused, ['69ad3db5:1', 'e8e8f618:13']);
  assert.ok(Object.isFrozen(paused));
});

test('sanitizePaused treats anything that is not a list as nothing paused', () => {
  for (const raw of [null, undefined, 'x', { a: 1 }, 7]) assert.deepEqual(sanitizePaused(raw), []);
});

test('togglePaused pauses a playing camera and plays a paused one, without changing the input', () => {
  // Arrange
  const before = Object.freeze(['69ad3db5:2']);

  // Act
  const paused = togglePaused(before, camA);
  const played = togglePaused(paused, camB);

  // Assert
  assert.deepEqual(before, ['69ad3db5:2']);
  assert.deepEqual(paused, ['69ad3db5:2', '69ad3db5:1']);
  assert.deepEqual(played, ['69ad3db5:1']);
});

test('isPaused answers for one camera and is false for an empty tile', () => {
  const paused = ['69ad3db5:1'];
  assert.equal(isPaused(paused, camA), true);
  assert.equal(isPaused(paused, camB), false);
  assert.equal(isPaused(paused, null), false);
});

test('withAllPaused adds every camera and keeps the ones already paused', () => {
  // Arrange
  const before = Object.freeze(['aaaaaaaa:5']);

  // Act
  const paused = withAllPaused(before, [camA, camB, camA]);

  // Assert
  assert.deepEqual(paused, ['aaaaaaaa:5', '69ad3db5:1', '69ad3db5:2']);
  assert.deepEqual(before, ['aaaaaaaa:5']);
});

test('pauseSummary counts only cameras that exist now', () => {
  // A camera removed from the app may still be in the list; it is not counted.
  const summary = pauseSummary(['69ad3db5:1', 'aaaaaaaa:5'], [camA, camB, camC]);
  assert.deepEqual(summary, { paused: 1, playing: 2 });
});
