// Faces are accepted only on a person the detector follows, and only when big, sure and sharp enough:
// the bean bag, the phone and the clock overlay must never become face groups again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { faceOnPerson, MIN_ACCEPT_PX, ownerOf, qualityProblem } from '../public/js/lab/face-gate.js';
import { createFaceLayer } from '../public/js/lab/core-faces.js';
import { createFaceBook } from '../public/js/lab/face-book.js';

const person = { id: 7, confirmed: true, x: 0.4, y: 0.2, w: 0.1, h: 0.5 };
const faceOn = { x: 0.43, y: 0.21, w: 0.04, h: 0.06 }; // on the person's head
const beanBag = { x: 0.1, y: 0.7, w: 0.05, h: 0.06 }; // nowhere near anyone

test('faceOnPerson: a face on the top of the box, not one at the feet, beside it or wider than the person', () => {
  assert.ok(faceOnPerson(faceOn, person));
  assert.equal(faceOnPerson({ ...faceOn, y: 0.6 }, person), false, 'at the feet');
  assert.equal(faceOnPerson({ ...faceOn, x: 0.6 }, person), false, 'beside the person');
  assert.equal(faceOnPerson({ ...faceOn, x: 0.38, w: 0.14 }, person), false, 'wider than the person');
  assert.equal(faceOnPerson(faceOn, null), false);
});

test('ownerOf: a face with no person around it (the bean bag) belongs to nobody', () => {
  assert.equal(ownerOf(beanBag, undefined, [person]), null);
  assert.equal(ownerOf(beanBag, { personId: null }, []), null, 'a room-scan "person" is not a followed person');
});

test('ownerOf: a head close-up face is its person\'s only when it sits on their box', () => {
  assert.equal(ownerOf(faceOn, { personId: 7, box: person }, []), 7);
  // The close-up also showed a neighbour's face: not person 7's, and nobody else is followed there.
  assert.equal(ownerOf({ ...faceOn, x: 0.56 }, { personId: 7, box: person }, [person]), null);
  // Another followed person's face in the close-up goes to that person.
  const other = { id: 9, confirmed: true, x: 0.53, y: 0.2, w: 0.1, h: 0.5 };
  assert.equal(ownerOf({ ...faceOn, x: 0.56 }, { personId: 7, box: person }, [person, other]), 9);
  assert.equal(ownerOf(faceOn, undefined, [{ ...person, confirmed: false }]), null, 'not yet confirmed: not followed');
});

test('qualityProblem: small, unsure and blurry faces are not kept', () => {
  const good = { sizePx: 60, score: 0.93, sharpness: 45 };
  assert.equal(qualityProblem(good), '');
  assert.equal(qualityProblem({ ...good, sizePx: MIN_ACCEPT_PX - 1 }), 'small');
  assert.equal(qualityProblem({ ...good, score: 0.79 }), 'unsure', 'the back of a head beside the clock scored 0.79');
  assert.equal(qualityProblem({ ...good, sharpness: 5 }), 'blurry');
  assert.equal(qualityProblem({ ...good, sharpness: NaN }), 'blurry');
});

/** A unit vector of 128 numbers, different for each `seed`. */
function embedding(seed) {
  const v = Float32Array.from({ length: 128 }, (_, i) => Math.sin(seed * 31 + i * 0.7));
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

function faceRead(box, seed, extra = {}) {
  const thumb = { closed: false, close() { this.closed = true; } };
  return { ...box, area: 0, score: 0.95, sizePx: 80, sharpness: 60, turned: false, embedding: embedding(seed), thumb, landmarks: null, ...extra };
}

/** One face layer with a real face book, a fake detector answering `found`, and the people followed. */
function layerWith(found, people) {
  const book = createFaceBook();
  const shared = { book, thumbs: new Map(), store: { addFace: () => {} }, groupRef: () => ({}) };
  const linked = [];
  const tracker = {
    list: () => people, raw: () => people, faceVotes: () => 0,
    linkFace: (id, group) => linked.push([id, group]),
  };
  const layer = createFaceLayer({ shared, camera: { key: null, name: '' }, storing: () => false, wallClock: () => 0 });
  const detector = { faces: async () => ({ faces: found, engine: 'test', ms: 1 }) };
  return { layer, book, linked, tracker, detector, shared };
}

const video = { videoWidth: 1920, videoHeight: 1080 };

test('a bean-bag-like face with no person around it is not grouped, linked or kept', async () => {
  const bag = faceRead(beanBag, 1);
  const t = layerWith([bag], []);
  await t.layer.look(t.detector, video, { crops: [{}], kind: 'test', heads: [] }, t.tracker, () => true);
  assert.equal(t.book.groups().length, 0, 'no face group is made');
  assert.equal(t.shared.thumbs.size, 0);
  assert.ok(bag.thumb.closed, 'its picture is freed');
  assert.deepEqual(t.linked, []);
  assert.match(t.layer.state().found[0].why, /not on a followed person/);
  assert.equal(t.layer.state().tally.noPerson, 1);
});

test('a face from a room-scan "person" head look (no followed person) is not kept', async () => {
  const f = faceRead(faceOn, 2);
  const t = layerWith([f], []); // the room scan listed someone here; the detector follows nobody
  await t.layer.look(t.detector, video, { crops: [{}], kind: 'test', heads: [{ personId: null }] }, t.tracker, () => true);
  assert.equal(t.book.groups().length, 0);
});

test('a clear face on a followed person is grouped and tied to them', async () => {
  const f = faceRead(faceOn, 3);
  const t = layerWith([f], [person]);
  await t.layer.look(t.detector, video, { crops: [{}], kind: 'test', heads: [{ personId: 7, box: person }] }, t.tracker, () => true);
  assert.equal(t.book.groups().length, 1);
  assert.deepEqual(t.linked, [[7, t.book.groups()[0].id]]);
  assert.equal(t.shared.thumbs.size, 1);
});

test('a blurry face on a followed person is shown but not grouped', async () => {
  const f = faceRead(faceOn, 4, { sharpness: 3 });
  const t = layerWith([f], [person]);
  await t.layer.look(t.detector, video, { crops: [{}], kind: 'test', heads: [{ personId: 7, box: person }] }, t.tracker, () => true);
  assert.equal(t.book.groups().length, 0);
  assert.match(t.layer.state().found[0].why, /too blurry/);
});

test('face looks are planned only for followed people: nobody followed, no look', () => {
  const t = layerWith([], []);
  assert.equal(t.layer.plan(0, { video, people: [] }), null);
  const plan = t.layer.plan(10_000, { video, people: [person] });
  assert.equal(plan.heads.length, 1);
  assert.equal(plan.heads[0].personId, 7);
  assert.deepEqual(plan.heads[0].box, { x: person.x, y: person.y, w: person.w, h: person.h });
});

test('face finding rests after repeated failures, then tries again by itself', async () => {
  const t = layerWith([], [person]);
  const broken = { faces: async () => { throw new Error('the detection worker is restarting'); } };
  for (let i = 0; i < 3; i += 1) await t.layer.look(broken, video, { crops: [{}], kind: 'test', heads: [] }, t.tracker, () => true);
  const s = t.layer.state();
  assert.match(s.note, /paused .* trying again in 5 s/);
  assert.ok(s.nextAt > performance.now() + 4000, 'rests about 5 s');
  assert.equal(t.layer.due(s.nextAt), true, 'then it is due again (never stopped for good)');
});
