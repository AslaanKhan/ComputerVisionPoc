import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  containment, describeCarried, dropLookalikes, expandRect, fromCrop, inventory, lookedAt, mapCropDetections,
  mergeDetections, onlyExpected, pickCrops, touchesCut,
} from '../public/js/lab/objects.js';
import { createTracker } from '../public/js/lab/tracker.js';

const near = (a, b) => Math.abs(a - b) < 1e-9;
const box = (label, x, y, w, h, score = 0.8) => ({ label, score, x, y, w, h });

test('expandRect grows a box by the margin and keeps it inside the picture', () => {
  const r = expandRect({ x: 0.4, y: 0.4, w: 0.2, h: 0.2 }, 0.2, 0);
  assert.ok(near(r.w, 0.28) && near(r.x, 0.36));
  const edge = expandRect({ x: 0.9, y: 0, w: 0.1, h: 0.1 }, 0.2, 0.3);
  assert.ok(near(edge.x + edge.w, 1) && near(edge.y, 0) && near(edge.w, 0.3));
});

test('pickCrops joins overlapping areas, drops huge ones and keeps the biggest first', () => {
  const crops = pickCrops([
    { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
    { x: 0.12, y: 0.12, w: 0.1, h: 0.1 }, // overlaps the first: joined
    { x: 0.7, y: 0.7, w: 0.05, h: 0.05 },
    { x: 0, y: 0, w: 0.9, h: 0.9 }, // too big for a close-up
  ], 3);
  assert.equal(crops.length, 2);
  assert.ok(crops[0].x < 0.2 && crops[0].w * crops[0].h >= crops[1].w * crops[1].h);
  assert.equal(pickCrops([{ x: 0.1, y: 0.1, w: 0.1, h: 0.1 }, { x: 0.7, y: 0.7, w: 0.1, h: 0.1 }], 1).length, 1);
});

test('fromCrop and mapCropDetections put close-up boxes back and drop things cut by the edge', () => {
  const crop = { x: 0.5, y: 0.25, w: 0.5, h: 0.5 };
  const mapped = fromCrop(box('cup', 0.2, 0.2, 0.2, 0.4), crop);
  assert.ok(near(mapped.x, 0.6) && near(mapped.y, 0.35) && near(mapped.w, 0.1) && near(mapped.h, 0.2));
  assert.equal(touchesCut(box('a', 0, 0.3, 0.2, 0.2), crop), true); // left edge is a cut
  assert.equal(touchesCut(box('a', 0.8, 0.3, 0.2, 0.2), crop), false); // right edge is the picture's edge
  const kept = mapCropDetections([box('cup', 0.2, 0.2, 0.2, 0.2), box('person', 0, 0.1, 0.5, 0.8)], crop);
  assert.deepEqual(kept.map((d) => d.label), ['cup']);
});

test('mergeDetections keeps the same thing once, as its surest box', () => {
  const merged = mergeDetections([
    box('person', 0.1, 0.1, 0.3, 0.6, 0.6),
    box('person', 0.12, 0.12, 0.25, 0.5, 0.9), // inside the first: the same person
    box('chair', 0.12, 0.12, 0.25, 0.5, 0.5), // another kind: kept
    box('person', 0.7, 0.1, 0.2, 0.6, 0.7), // another person
  ]);
  const people = merged.filter((d) => d.label === 'person');
  assert.equal(people.length, 2);
  const first = people.find((p) => p.x < 0.5);
  assert.ok(near(first.w, 0.25) && near(first.score, 0.9), 'the surer box, not the bigger one');
  assert.equal(merged.length, 3);
  assert.ok(near(Math.round(containment(box("a", 0, 0, 1, 1), box("b", 0.2, 0.2, 0.1, 0.1)) * 1e6), 1e6));
});

test('describeCarried lists what each person has with them', () => {
  const [person, phone, far, other] = describeCarried([
    box('person', 0.1, 0.1, 0.3, 0.8),
    box('cell phone', 0.2, 0.4, 0.05, 0.05),
    box('chair', 0.7, 0.5, 0.2, 0.3),
    box('person', 0.6, 0.1, 0.3, 0.8),
  ]);
  assert.deepEqual(person.items, ['cell phone']);
  assert.deepEqual(phone.items, []);
  assert.deepEqual(far.items, []);
  assert.deepEqual(other.items, ['chair']);
});

test('inventory counts each kind, most first', () => {
  const list = inventory([box('chair', 0, 0, 0.1, 0.1, 0.5), box('person', 0, 0, 0.1, 0.1, 0.9), box('chair', 0, 0, 0.1, 0.1, 0.7)]);
  assert.deepEqual(list, [{ label: 'chair', count: 2, best: 0.7 }, { label: 'person', count: 1, best: 0.9 }]);
});

test('a close-up ignores big non-person guesses (a blanket-covered person read as a cat) but keeps people', () => {
  const crop = { x: 0.2, y: 0.2, w: 0.4, h: 0.4 };
  const kept = mapCropDetections([
    box('cat', 0.1, 0.1, 0.8, 0.8, 0.7), // fills the close-up: ignored
    box('person', 0.1, 0.1, 0.8, 0.8, 0.6), // a person may fill it
    box('cell phone', 0.5, 0.5, 0.1, 0.1, 0.5), // small things are what close-ups are for
  ], crop);
  assert.deepEqual(kept.map((d) => d.label), ['person', 'cell phone']);
});

test('dropLookalikes removes another guess at the same body, not things the person holds', () => {
  const kept = dropLookalikes([
    box('person', 0.2, 0.2, 0.4, 0.4),
    box('cat', 0.22, 0.22, 0.35, 0.35), // most of the person: the same body
    box('cell phone', 0.3, 0.3, 0.05, 0.05), // small: kept
    box('dog', 0.7, 0.7, 0.2, 0.2), // elsewhere: kept
  ]);
  assert.deepEqual(kept.map((d) => d.label), ['person', 'cell phone', 'dog']);
});

test('onlyExpected hides kinds that are almost always mistakes indoors', () => {
  const kept = onlyExpected([box('person', 0, 0, 0.1, 0.1), box('donut', 0, 0, 0.1, 0.1), box('toothbrush', 0, 0, 0.1, 0.1), box('cell phone', 0, 0, 0.1, 0.1)]);
  assert.deepEqual(kept.map((d) => d.label), ['person', 'cell phone']);
});

test('weak but repeated hints add up; one strong mistake on its own does not', () => {
  const tracker = createTracker({ maxMissed: 20 });
  const at = (label, score) => [box(label, 0.4, 0.4, 0.2, 0.3, score)];
  let [t] = tracker.update(at('person', 0.25));
  assert.equal(t.confirmed, false);
  for (let i = 0; i < 3; i += 1) [t] = tracker.update(at('person', 0.25));
  assert.equal(t.confirmed, true, 'four sightings at 25% are enough');
  assert.ok(t.score > 0.9);

  const other = createTracker();
  const [once] = other.update([box('train', 0.1, 0.1, 0.2, 0.2, 0.69)]);
  assert.equal(once.confirmed, false, 'never on one look alone');
});

test('the detector changing its mind keeps one track, and the evidence picks the label', () => {
  const tracker = createTracker({ maxMissed: 20 });
  const body = (label, score) => [box(label, 0.4, 0.4, 0.2, 0.3, score)];
  tracker.update(body('person', 0.3));
  tracker.update(body('cat', 0.35));
  tracker.update(body('person', 0.3));
  const [t] = tracker.update(body('person', 0.28));
  assert.equal(t.id, 1);
  assert.equal(t.label, 'person');
  assert.ok(t.evidence.cat > 0 && t.evidence.person > t.evidence.cat);
});

test('looks that cover a thing and miss it wear its evidence down; looks elsewhere do not', () => {
  const tracker = createTracker({ maxMissed: 50 });
  for (let i = 0; i < 6; i += 1) tracker.update([box('cell phone', 0.5, 0.5, 0.03, 0.05, 0.5)]);
  let [t] = tracker.update([], { looked: () => false });
  assert.equal(t.confirmed, true, 'not looked at: no evidence lost');
  for (let i = 0; i < 12; i += 1) [t] = tracker.update([]);
  assert.ok(!t || t.confirmed === false, 'looked at and missing: fades out');
});

test('a tracked thing that only wobbles does not grow a path', () => {
  const tracker = createTracker();
  tracker.update([box('person', 0.4, 0.4, 0.2, 0.2)]);
  tracker.update([box('person', 0.405, 0.398, 0.21, 0.2)]);
  const [still] = tracker.update([box('person', 0.398, 0.402, 0.2, 0.19)]);
  assert.equal(still.trail.length, 1);
  tracker.update([box('person', 0.45, 0.4, 0.2, 0.2)]);
  const [moved] = tracker.update([box('person', 0.45, 0.4, 0.2, 0.2)]);
  assert.equal(moved.trail.length, 2);
});

test('a moving area that changes shape back and forth does not draw a zig-zag', () => {
  const tracker = createTracker();
  let track;
  // The centre jumps 0.06 left and right every frame (an arm, then a shadow), with no real movement.
  for (let i = 0; i < 20; i += 1) [track] = tracker.update([box('', i % 2 ? 0.43 : 0.37, 0.4, 0.2, 0.2)]);
  assert.ok(track.trail.length <= 2, `path has ${track.trail.length} points`);
});

test('lookedAt: very big things are covered by every look, others only inside a close-up', () => {
  const phone = { x: 0.5, y: 0.5, w: 0.03, h: 0.05 };
  assert.equal(lookedAt({ x: 0.1, y: 0.1, w: 0.6, h: 0.6 }, []), true);
  assert.equal(lookedAt({ x: 0.1, y: 0.1, w: 0.2, h: 0.3 }, []), false);
  assert.equal(lookedAt(phone, []), false);
  assert.equal(lookedAt(phone, [{ x: 0.4, y: 0.4, w: 0.3, h: 0.3 }]), true);
  assert.equal(lookedAt(phone, [{ x: 0, y: 0, w: 0.3, h: 0.3 }]), false);
});
