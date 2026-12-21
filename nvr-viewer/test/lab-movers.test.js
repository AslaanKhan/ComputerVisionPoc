import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMoverNames, LOOK_MIN_SHARE, pickLooks } from '../public/js/lab/movers.js';

const box = (label, score, x, y, w, h) => ({ label, score, x, y, w, h });
const walker = { id: 1, box: { x: 0.4, y: 0.3, w: 0.1, h: 0.3 } };

test('pickLooks takes never-looked moving areas first, then the longest unseen, with roomy close-ups', () => {
  const tracks = [{ id: 1, x: 0.1, y: 0.1, w: 0.05, h: 0.1 }, { id: 2, x: 0.5, y: 0.5, w: 0.1, h: 0.2 }, { id: 3, x: 0.7, y: 0.1, w: 0.1, h: 0.1 }];
  const looks = pickLooks(tracks, new Map([[2, 100], [3, 50]]), 2);
  assert.deepEqual(looks.map((l) => l.id), [1, 3]);
  for (const l of looks) {
    assert.ok(l.crop.w >= LOOK_MIN_SHARE - 1e-9 && l.crop.h >= LOOK_MIN_SHARE - 1e-9);
    assert.ok(l.crop.x <= l.box.x && l.crop.x + l.crop.w >= l.box.x + l.box.w);
  }
});

test('a moving area is named only after more than one look agrees', () => {
  const names = createMoverNames();
  names.record([walker], [box('person', 0.9, 0.39, 0.28, 0.12, 0.34)], [], 0);
  assert.equal(names.nameOf(1, 0).confirmed, false);
  names.record([walker], [box('person', 0.8, 0.4, 0.29, 0.11, 0.33)], [], 100);
  const n = names.nameOf(1, 100);
  assert.equal(n.label, 'person');
  assert.equal(n.confirmed, true);
  assert.ok(n.score > 0.9);
});

test('looks that miss wear a name down, and unknown areas have no name', () => {
  const names = createMoverNames();
  names.record([walker], [box('person', 0.6, 0.4, 0.3, 0.1, 0.3)], [], 0);
  names.record([walker], [box('person', 0.6, 0.4, 0.3, 0.1, 0.3)], [], 0);
  assert.equal(names.nameOf(1, 0).confirmed, true);
  for (let i = 0; i < 4; i += 1) names.record([walker], [], [], 0);
  assert.equal(names.nameOf(1, 0).confirmed, false);
  assert.deepEqual(names.nameOf(9, 0), { label: '', score: 0, confirmed: false, items: [] });
});

test('a person is preferred, and a listed room item behind the moving area is not credited to it', () => {
  const names = createMoverNames();
  const room = [{ label: 'chair', x: 0.4, y: 0.4, w: 0.1, h: 0.15 }];
  const finds = [box('chair', 0.95, 0.4, 0.4, 0.1, 0.15), box('person', 0.5, 0.38, 0.27, 0.14, 0.36)];
  names.record([walker], finds, room, 0);
  names.record([walker], finds, room, 0);
  assert.equal(names.nameOf(1, 0).label, 'person');
  const alone = createMoverNames();
  alone.record([walker], [finds[0]], room, 0);
  assert.equal(alone.nameOf(1, 0).label, '', 'only the room chair was found: no name, a miss');
});

test('a person carries small things inside them, never furniture, and only for a few seconds', () => {
  const names = createMoverNames();
  const finds = [box('person', 0.9, 0.4, 0.3, 0.1, 0.3), box('backpack', 0.6, 0.42, 0.35, 0.05, 0.08), box('chair', 0.7, 0.41, 0.45, 0.05, 0.1)];
  names.record([walker], finds, [], 1000);
  names.record([walker], finds, [], 1100);
  assert.deepEqual(names.nameOf(1, 1100).items, ['backpack']);
  assert.deepEqual(names.nameOf(1, 9000).items, []);
});

test('weak guesses, clothing and one-off sightings are not shown as carried, and worn things never name an area', () => {
  const names = createMoverNames();
  const person = box('person', 0.9, 0.4, 0.3, 0.1, 0.3);
  const worn = [box('bracelet', 0.9, 0.42, 0.4, 0.01, 0.01), box('sneakers', 0.8, 0.42, 0.55, 0.04, 0.04)];
  names.record([walker], [person, ...worn, box('cell phone', 0.3, 0.42, 0.4, 0.02, 0.03)], [], 0);
  names.record([walker], [person, ...worn, box('laptop', 0.8, 0.41, 0.4, 0.05, 0.05)], [], 100);
  assert.deepEqual(names.nameOf(1, 100).items, [], 'laptop seen once, phone too weak, clothing never');
  const desk = createMoverNames();
  desk.record([walker], [box('desk', 0.95, 0.38, 0.35, 0.14, 0.2)], [], 0);
  desk.record([walker], [box('desk', 0.95, 0.38, 0.35, 0.14, 0.2)], [], 0);
  assert.equal(desk.nameOf(1, 0).label, '', 'a desk does not move: it is not what moved');
  const feet = createMoverNames();
  feet.record([walker], [box('sneakers', 0.95, 0.41, 0.5, 0.06, 0.08)], [], 0);
  feet.record([walker], [box('sneakers', 0.95, 0.41, 0.5, 0.06, 0.08)], [], 0);
  assert.equal(feet.nameOf(1, 0).label, '');
});

test('a find far smaller than a moving area that is not a person does not name it', () => {
  const names = createMoverNames();
  const big = { id: 2, box: { x: 0.2, y: 0.2, w: 0.4, h: 0.4 } };
  names.record([big], [box('cell phone', 0.9, 0.3, 0.3, 0.03, 0.05)], [], 0);
  assert.equal(names.nameOf(2, 0).label, '');
});

test('keepOnly forgets moving areas no longer followed', () => {
  const names = createMoverNames();
  names.record([walker, { id: 2, box: walker.box }], [box('person', 0.9, 0.4, 0.3, 0.1, 0.3)], [], 0);
  assert.equal(names.size(), 2);
  names.keepOnly([2]);
  assert.equal(names.size(), 1);
});

import { mapCropDetections } from '../public/js/lab/objects.js';

test('review fixes: a seated person cut by the close-up edge still counts, and is never a room item', () => {
  const crop = { x: 0.4, y: 0.3, w: 0.25, h: 0.25 };
  const cutPerson = { label: 'person', score: 0.8, x: 0.1, y: 0, w: 0.6, h: 1 }; // 0..1 of the close-up, cut top and bottom
  assert.equal(mapCropDetections([cutPerson], crop).length, 0, 'room-scan quarters still drop cut things');
  assert.equal(mapCropDetections([cutPerson], crop, { keepCutPeople: true }).length, 1);
  const seated = box('person', 0.8, 0.4, 0.3, 0.1, 0.3);
  const names = createMoverNames();
  const room = [{ label: 'person', x: 0.4, y: 0.3, w: 0.1, h: 0.3 }];
  names.record([walker], [seated], room, 0);
  names.record([walker], [seated], room, 0);
  assert.equal(names.nameOf(1, 0).label, 'person');
});

test('review fixes: an area that vanished this frame is not looked at', () => {
  const tracks = [{ id: 1, x: 0.1, y: 0.1, w: 0.1, h: 0.1, missed: 2 }, { id: 2, x: 0.5, y: 0.5, w: 0.1, h: 0.1, missed: 0 }];
  assert.deepEqual(pickLooks(tracks, new Map(), 2).map((l) => l.id), [2]);
});
