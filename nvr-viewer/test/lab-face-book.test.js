import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_MS, createFaceBook, groupReport, groupScore, isPoor, mergeSaved } from '../public/js/lab/face-book.js';
import { landmarksInBox, normalise } from '../public/js/lab/faces.js';

// Unit vectors at a chosen cosine to a base direction, so similarities are exact.
const DIM = 8;
const axis = (i) => normalise(Array.from({ length: DIM }, (_, k) => (k === i ? 1 : 0)));
/** A vector with cosine `c` to axis(i), leaning towards axis(j). */
const near = (i, c, j = (i + 1) % DIM) => normalise(Array.from({ length: DIM }, (_, k) => (k === i ? c : k === j ? Math.sqrt(1 - c * c) : 0)));

const clean = (embedding, extra = {}) => ({ embedding, sizePx: 90, score: 0.95, sharpness: 120, ...extra });
const small = (embedding) => clean(embedding, { sizePx: 34, sharpness: 20 });

test('faces of one person join one group; a different person starts another', () => {
  const book = createFaceBook();
  const [a] = book.addFrame([clean(axis(0))], 0);
  assert.equal(a.isNew, true);
  const [again] = book.addFrame([clean(near(0, 0.7))], 10);
  assert.equal(again.id, a.id);
  const [b] = book.addFrame([clean(axis(3))], 20);
  assert.notEqual(b.id, a.id);
  assert.deepEqual(book.groups().map((g) => [g.label, g.seen]), [['Face A', 2], ['Face B', 1]]);
});

test('two faces in the same frame never go into the same group', () => {
  const book = createFaceBook();
  const [a] = book.addFrame([clean(axis(0))], 0);
  // Two people in one frame who both look like Face A: the closer one joins, the other is left unread.
  const [first, second] = book.addFrame([clean(near(0, 0.6)), clean(near(0, 0.8, 2))], 10);
  assert.equal(second.id, a.id);
  assert.equal(first.id, null);
  assert.equal(first.why, 'taken');
  // Two new faces in one frame start two groups.
  const fresh = createFaceBook();
  const pair = fresh.addFrame([clean(axis(0)), clean(near(0, 0.9))], 0);
  assert.notEqual(pair[0].id, pair[1].id);
  assert.equal(fresh.groups().length, 2);
});

test('a face between two groups joins neither (no clear margin)', () => {
  const book = createFaceBook();
  book.addFrame([clean(axis(0))], 0);
  book.addFrame([clean(axis(1))], 0);
  // Equally like both groups (cosine ~0.6 to each).
  const between = normalise(Array.from({ length: DIM }, (_, k) => (k < 2 ? 0.6 : k === 2 ? Math.sqrt(1 - 0.72) : 0)));
  const [r] = book.addFrame([clean(between)], 5);
  assert.equal(r.id, null);
  assert.equal(r.why, 'between');
  assert.equal(book.groups().length, 2, 'and starts no new group either');
});

test('small or blurry faces need a higher similarity to join, and are never kept as samples', () => {
  const book = createFaceBook();
  const [a] = book.addFrame([clean(axis(0))], 0);
  assert.equal(isPoor(small(axis(0))), true);
  assert.equal(isPoor(clean(axis(0), { score: 0.8 })), true, 'a face the detector is unsure of is poor too');
  assert.equal(isPoor(clean(axis(0))), false);
  const [weak] = book.addFrame([small(near(0, 0.4))], 1); // fine for a clear face, too low for a small one
  assert.equal(weak.id, null);
  const [strong] = book.addFrame([small(near(0, 0.6))], 2);
  assert.equal(strong.id, a.id);
  assert.equal(book.samples()[0].kept.length, 1, 'the small face did not become a sample');
  assert.equal(book.addFrame([small(axis(5))], 3)[0].id, null, 'and cannot start a group');
});

test('an unclear face (just under the threshold) starts a group only when it is clean', () => {
  const book = createFaceBook();
  book.addFrame([clean(axis(0))], 0);
  const unclear = near(0, 0.32);
  const [r] = book.addFrame([clean(unclear, { sizePx: 45, sharpness: 40 })], 1); // clear enough to start, not clean
  assert.equal(r.id, null);
  assert.equal(r.why, 'unclear');
  const [s] = book.addFrame([clean(unclear)], 2);
  assert.equal(s.isNew, true);
});

test('a group is matched by its best few samples, so one odd sample cannot pull a stranger in', () => {
  const kept = [axis(0), near(0, 0.95), near(0, 0.9, 3), near(4, 0.99)]; // the last one is an outlier
  const stranger = near(4, 0.95);
  assert.ok(groupScore(kept, stranger) < 0.4);
  assert.ok(groupScore(kept, near(0, 0.9)) > 0.8);
});

test('a face is never put in a group it is told it cannot be (that person stands elsewhere)', () => {
  const book = createFaceBook();
  const [a] = book.addFrame([clean(axis(0))], 0);
  const [r] = book.addFrame([clean(near(0, 0.8), { forbid: new Set([a.id]) })], 1);
  assert.notEqual(r.id, a.id);
});

test('groups load from the findings database with their names and keep their database ids', () => {
  const book = createFaceBook();
  book.load([
    { id: 'g_aaaaaaaaaaaa', label: 'Face C', name: 'Juned', embeddings: [Array.from(axis(0))], lastSeenAt: 1000 },
    { id: 'g_bbbbbbbbbbbb', label: 'Face D', name: null, embeddings: [] }, // no samples: skipped
  ], { now: 50 });
  const [r] = book.addFrame([clean(near(0, 0.8))], 60);
  assert.equal(book.dbIdOf(r.id), 'g_aaaaaaaaaaaa');
  assert.equal(book.nameOf(r.id), 'Juned');
  assert.equal(book.idOfDb('g_aaaaaaaaaaaa'), r.id);
  const [n] = book.addFrame([clean(axis(4))], 70);
  assert.equal(book.nameOf(n.id), 'Face D', 'new labels continue after the loaded ones');
  assert.equal(book.dbIdOf(n.id), null);
  book.bind(n.id, 'g_cccccccccccc', 'Face K');
  assert.equal(book.dbIdOf(n.id), 'g_cccccccccccc');
  assert.equal(book.nameOf(n.id), 'Face K');
  book.rename(n.id, '  Sam  ');
  assert.equal(book.nameOf(n.id), 'Sam');
});

test('groupReport shows how tight each group is and how near its closest other group comes', () => {
  const [r1, r2] = groupReport([
    { id: 1, label: 'Face A', kept: [axis(0), near(0, 0.8)] },
    { id: 2, label: 'Face B', kept: [axis(2)] },
  ]);
  assert.ok(Math.abs(r1.within.mean - 0.8) < 1e-6);
  assert.equal(r1.nearest.label, 'Face B');
  assert.ok(r1.nearest.s.max < 0.1);
  assert.equal(r2.within, null, 'one sample: nothing to compare within');
});

test('the single-face add() still works for callers that read one face at a time', () => {
  const book = createFaceBook();
  assert.ok(book.add(axis(0), { now: 0, sizePx: 80, score: 0.95, sharpness: 100 }).isNew);
  assert.equal(book.add(axis(5), { now: 0, sizePx: 30, score: 0.5, sharpness: 10 }), null);
});

test('only strong matches become samples, so a chain of borderline matches cannot walk a group to someone else', () => {
  const book = createFaceBook();
  const [a] = book.addFrame([clean(axis(0))], 0);
  // Each face is a little further from the first: 0.47 to the group, then 0.47 to that face, and so on.
  const step1 = near(0, 0.47, 1);
  assert.equal(book.addFrame([clean(step1)], 1)[0].id, a.id, 'a borderline face joins…');
  assert.equal(book.samples()[0].kept.length, 1, '…but is not kept as a sample');
  const step2 = normalise(Array.from({ length: 8 }, (_, k) => (k === 1 ? 1 : 0))); // like step1 (0.88), not like the first (0)
  const [r] = book.addFrame([clean(step2)], 2);
  assert.notEqual(r.id, a.id, 'so the next step in the chain does not join');
});

const saved = (id, label, vectors, extra = {}) => ({ id, label, name: null, embeddings: vectors.map((v) => Array.from(v)), samples: vectors.length, ...extra });

test('a refresh adds groups made elsewhere, renames, drops deleted groups and re-reads moved samples', () => {
  const book = createFaceBook();
  book.load([saved('g_a', 'Face A', [axis(0)]), saved('g_b', 'Face B', [axis(1)]), saved('g_c', 'Face C', [axis(2)])], { now: 0 });
  const [a, b, c] = book.groups();
  const now = ACTIVE_MS * 5; // none of them matched lately
  const out = book.refresh([
    saved('g_a', 'Face A', [axis(2)], { name: 'Asha' }), // A's picture removed, C's moved into A
    saved('g_b', 'Face B', [axis(1)], { name: 'Asha' }), // merged by name
    saved('g_d', 'Face D', [axis(4)]), // made on another page
  ], { now });
  assert.deepEqual(out.removed, [c.id]);
  assert.equal(out.added.length, 1);
  assert.deepEqual(book.groups().map((g) => [g.id, g.label, g.name]), [[a.id, 'Face A', 'Asha'], [b.id, 'Face B', 'Asha'], [out.added[0], 'Face D', '']]);
  assert.equal(book.samples().find((g) => g.id === a.id).kept.length, 1);
  assert.equal(book.dbIdOf(out.added[0]), 'g_d');
  const [joined] = book.addFrame([clean(near(2, 0.9))], now + 1);
  assert.equal(joined.id, a.id, 'the moved picture now counts for Face A');
  const [fresh] = book.addFrame([clean(axis(6))], now + 2);
  assert.equal(book.groups().find((g) => g.id === fresh.id).label, 'Face E', 'letters go on after the database\'s');
});

test('a refresh leaves faces being matched now, and groups not saved yet, as they are', () => {
  const book = createFaceBook();
  book.load([saved('g_a', 'Face A', [axis(0)])], { now: 0 });
  const [busy] = book.addFrame([clean(near(0, 0.9))], 1000); // matched just now: has an unsaved second sample
  const [unsaved] = book.addFrame([clean(axis(5))], 1000); // a new group, no database id yet
  const out = mergeSaved(book.groups().map((g) => ({ ...g, kept: book.samples().find((x) => x.id === g.id).kept })), [saved('g_a', 'Face A', [axis(0)], { name: 'Ravi' })], { now: 2000, nextId: 50 });
  assert.deepEqual(out.removed, []);
  const a = out.groups.find((g) => g.id === busy.id);
  assert.deepEqual([a.name, a.kept.length], ['Ravi', 2], 'the name updates, the samples wait');
  assert.ok(out.groups.some((g) => g.id === unsaved.id));
  // Deleted in the database while being matched: kept until it goes quiet.
  assert.deepEqual(mergeSaved(out.groups, [], { now: 2000, nextId: 50 }).removed, []);
  assert.deepEqual(mergeSaved(out.groups, [], { now: 2000 + ACTIVE_MS, nextId: 50 }).removed, [busy.id]);
});

test('landmarks are sent as parts of the face box', () => {
  const f = { x: 0.5, y: 0.2, w: 0.1, h: 0.2, landmarks: [[0.53, 0.28], [0.57, 0.28], [0.55, 0.32], [0.535, 0.36], [0.565, 0.36]] };
  assert.deepEqual(landmarksInBox(f), [[0.3, 0.4], [0.7, 0.4], [0.5, 0.6], [0.35, 0.8], [0.65, 0.8]]);
  assert.equal(landmarksInBox({ ...f, landmarks: undefined }), null);
  assert.equal(landmarksInBox({ ...f, w: 0 }), null);
  assert.equal(landmarksInBox({ ...f, landmarks: f.landmarks.map(() => [9, 9]) }), null);
});
