import test from 'node:test';
import assert from 'node:assert/strict';
import { abilityFacts, abilityLabels, abilitySummary, cameraAbilities, canSteer } from '../public/js/abilities.js';

test('abilities: sound from either stream, moving from the recorder answer', () => {
  const camera = { main: { audio: 'G.711alaw' }, sub: { audio: '' } };
  const asking = cameraAbilities(camera, undefined);
  assert.deepEqual(asking, { sound: 'G.711alaw', move: null, zoom: null, checked: false });
  assert.match(abilitySummary(asking), /Has sound; checking/);
  const fixed = cameraAbilities({ main: {}, sub: {} }, { move: false, zoom: false });
  assert.equal(canSteer(fixed), false);
  assert.deepEqual(abilityLabels(fixed), []);
  assert.match(abilitySummary(fixed), /No sound; it cannot move or zoom by itself/);
  const ptz = cameraAbilities(camera, { move: true, zoom: true });
  assert.deepEqual(abilityLabels(ptz).map((l) => l.text), ['Sound', 'Moves', 'Zooms']);
  const busy = cameraAbilities(camera, null);
  assert.match(abilityFacts(busy)[1][1], /busy/);
  assert.match(abilityFacts(fixed)[3][1], /scroll/);
});
