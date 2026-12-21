import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cameraKey, emptyMap, linksFrom, missingReturns, placeCard, sanitizeMap, setLinks } from '../tools/lab/camera-map.js';

const A = cameraKey('69ad3db5', 16);
const B = cameraKey('69ad3db5', 2);
const C = cameraKey('69ad3db5', 1);

test('cards are placed within the board, and the map is not changed in place', () => {
  const map = emptyMap();
  const moved = placeCard(map, A, -20, 99999);
  assert.deepEqual(moved.cards[A], { x: 0, y: 6000 });
  assert.deepEqual(map.cards, {});
});

test('an edge can lead to several cameras, and setting it again replaces them', () => {
  let map = setLinks(emptyMap(), A, 'left', [B, C, B, A]);
  assert.deepEqual(linksFrom(map, A, 'left'), [B, C], 'duplicates and itself dropped');
  map = setLinks(map, A, 'left', [C]);
  assert.deepEqual(linksFrom(map, A, 'left'), [C]);
  map = setLinks(map, A, 'left', []);
  assert.deepEqual(map.links, []);
});

test('missingReturns lists cameras that lead here with no way back set yet', () => {
  let map = setLinks(emptyMap(), A, 'left', [B]);
  assert.deepEqual(missingReturns(map, B), [A]);
  map = setLinks(map, B, 'right', [A]);
  assert.deepEqual(missingReturns(map, B), []);
});

test('sanitizeMap drops malformed cards and links', () => {
  const map = sanitizeMap({
    cards: { [A]: { x: 10, y: 'x' }, 'bad key': { x: 1, y: 1 }, [B]: null },
    links: [{ from: A, edge: 'left', to: B }, { from: A, edge: 'left', to: B }, { from: A, edge: 'sideways', to: B }, { from: A, edge: 'near', to: A }, null],
  });
  assert.deepEqual(map.cards, { [A]: { x: 10, y: 0 } });
  assert.deepEqual(map.links, [{ from: A, edge: 'left', to: B }]);
  assert.deepEqual(sanitizeMap('nonsense'), emptyMap());
});
