import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore, isSafeName } from '../tools/lab/store.js';
import { scoreFrame, summarise, sweep } from '../tools/lab/scoring.js';

const box = (label, x, y, w, h, score = 1) => ({ label, score, x, y, w, h });

test('the test-set store only takes plain .jpg and .json names', () => {
  for (const ok of ['office-entry-20261221-013000.jpg', 'a.json', 'cam1.2.json']) assert.equal(isSafeName(ok), true, ok);
  for (const bad of ['../x.jpg', 'a/b.jpg', 'A.jpg', 'x.png', '.json', 'x..jpg', '', null, 'c:\\x.jpg']) assert.equal(isSafeName(bad), false, String(bad));
});

test('the store saves, lists, reads and removes files, and rejects broken marks', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-store-'));
  try {
    const store = createStore(dir);
    await store.write('f1.json', Buffer.from('{"marks":[]}'));
    await store.write('f1.jpg', Buffer.from([0xff, 0xd8, 0xff]));
    assert.deepEqual((await store.list()).map((f) => f.name), ['f1.jpg', 'f1.json']);
    assert.equal((await store.read('f1.json')).toString(), '{"marks":[]}');
    await assert.rejects(store.write('f2.json', Buffer.from('{broken')));
    await assert.rejects(store.read('../secret.json'), /Bad file name/);
    await store.remove('f1.jpg');
    assert.deepEqual((await store.list()).map((f) => f.name), ['f1.json']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('scoreFrame counts found, missed, invented and wrong kind, only for checked kinds', () => {
  const marks = [box('person', 0.1, 0.1, 0.2, 0.4), box('chair', 0.5, 0.5, 0.1, 0.1), box('chair', 0.7, 0.5, 0.1, 0.1), box('fan', 0, 0, 0.1, 0.1)];
  const answers = [
    box('person', 0.11, 0.1, 0.2, 0.4, 0.9), // found
    box('person', 0.12, 0.1, 0.2, 0.4, 0.5), // the same person twice: invented
    box('chair', 0.5, 0.5, 0.1, 0.1, 0.8), // found
    box('stool', 0.7, 0.5, 0.1, 0.1, 0.7), // on the other chair but the wrong kind (stool is checked)
    box('chair', 0.3, 0.8, 0.1, 0.1, 0.2), // below the cut-off: ignored
    box('lamp', 0.9, 0.9, 0.05, 0.05, 0.9), // lamp not checked in this frame: ignored
  ];
  const counts = scoreFrame(marks, answers, { checked: ['person', 'chair', 'stool'], minScore: 0.3 });
  assert.deepEqual(counts.person, { marks: 1, found: 1, missed: 0, invented: 1, wrongKind: 0 });
  assert.deepEqual(counts.chair, { marks: 2, found: 1, missed: 1, invented: 0, wrongKind: 0 });
  assert.deepEqual(counts.stool, { marks: 0, found: 0, missed: 0, invented: 1, wrongKind: 1 });
  assert.equal(counts.fan, undefined);
  const { overall } = summarise(counts);
  assert.equal(overall.found, 2);
  assert.equal(overall.recall, 2 / 3);
  assert.equal(overall.precision, 2 / 4);
});

test('sweep shows how a higher cut-off trades finds for fewer inventions', () => {
  const frames = [{ checked: ['person'], marks: [box('person', 0.1, 0.1, 0.2, 0.4)], answers: [box('person', 0.1, 0.1, 0.2, 0.4, 0.7), box('person', 0.6, 0.1, 0.1, 0.1, 0.3)] }];
  const [low, high] = sweep(frames, [0.25, 0.5]);
  assert.equal(low.overall.invented, 1);
  assert.equal(high.overall.invented, 0);
  assert.equal(high.overall.recall, 1);
});

import { boxAt, boxFromDrag, checkedKinds, cleanMark, freshSuggestions } from '../tools/lab/marks.js';

test('marking: a drag makes a box in either direction, a click makes none', () => {
  assert.deepEqual(boxFromDrag({ x: 0.5, y: 0.6 }, { x: 0.2, y: 0.1 }), { x: 0.2, y: 0.1, w: 0.3, h: 0.5 });
  assert.equal(boxFromDrag({ x: 0.5, y: 0.5 }, { x: 0.501, y: 0.6 }), null);
  const clamped = boxFromDrag({ x: -0.2, y: 0.5 }, { x: 0.3, y: 1.4 });
  assert.equal(clamped.x, 0);
  assert.ok(Math.abs(clamped.y + clamped.h - 1) < 1e-9);
});

test('marking: a click picks the smallest box under it', () => {
  const boxes = [{ x: 0, y: 0, w: 1, h: 1 }, { x: 0.4, y: 0.4, w: 0.2, h: 0.2 }];
  assert.equal(boxAt(boxes, { x: 0.5, y: 0.5 }), 1);
  assert.equal(boxAt(boxes, { x: 0.1, y: 0.1 }), 0);
  assert.equal(boxAt([], { x: 0.1, y: 0.1 }), -1);
});

test('marking: suggestions leave out weak ones and ones already marked', () => {
  const marks = [{ label: 'chair', x: 0.1, y: 0.1, w: 0.2, h: 0.2 }];
  const guesses = [
    { label: 'chair', score: 0.9, x: 0.11, y: 0.1, w: 0.2, h: 0.2 },
    { label: 'desk', score: 0.9, x: 0.11, y: 0.1, w: 0.2, h: 0.2 },
    { label: 'lamp', score: 0.2, x: 0.5, y: 0.5, w: 0.1, h: 0.1 },
  ];
  assert.deepEqual(freshSuggestions(guesses, marks).map((g) => g.label), ['desk']);
});

test('marking: checked kinds are as typed, or else the kinds marked', () => {
  const marks = [{ label: 'chair' }, { label: 'person' }, { label: 'chair' }];
  assert.deepEqual(checkedKinds(' Person , chair,, ', marks), ['person', 'chair']);
  assert.deepEqual(checkedKinds('', marks), ['chair', 'person']);
  assert.deepEqual(cleanMark({ label: ' Chair ', x: 0.123456, y: 0, w: 0.5, h: 0.25, extra: 1 }), { label: 'chair', x: 0.1235, y: 0, w: 0.5, h: 0.25 });
});
