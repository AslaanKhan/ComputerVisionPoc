import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { yawOf } from '../tools/lab/findings-angle.js';
import { createFindings, DAY_MS, MAX_SAMPLES } from '../tools/lab/findings-db.js';
import { createFindingsHandler, FINDINGS_PREFIX } from '../tools/lab/findings-routes.js';
import { openDatabase, SCHEMA_VERSION } from '../tools/lab/findings-schema.js';
import { parseFace, parseSighting } from '../tools/lab/findings-validate.js';

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const CAM = '1a2b3c4d:3';
const CAM2 = '1a2b3c4d:7';
const JPEG_B64 = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(100, 7)]).toString('base64');
const vector = (seed = 1) => Array.from({ length: 128 }, (_, i) => Math.sin(i * seed) / 10);

// Five landmarks in 0..1 of the face box: right eye, left eye, nose, right and left mouth corners.
const FRONT = [[0.3, 0.4], [0.7, 0.4], [0.5, 0.6], [0.35, 0.8], [0.65, 0.8]];
const withNose = (x, y) => FRONT.map((p, i) => (i === 2 ? [x, y] : p));

const faceBody = (over = {}) => ({
  groupId: null, camera: CAM, cameraName: 'Office entry', seenAt: T0, sizePx: 64, score: 0.9, sharpness: 120,
  embedding: vector(), thumb: JPEG_B64, ...over,
});
const sightingBody = (over = {}) => ({
  camera: CAM, cameraName: 'Office entry', trackId: 4, label: 'person', firstAt: T0, lastAt: T0 + 2000, score: 0.7,
  box: { x: 0.1, y: 0.2, w: 0.2, h: 0.5 }, thumb: JPEG_B64, ...over,
});

async function withFindings(fn, options = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-gallery-'));
  const clock = { now: T0 };
  const findings = createFindings({ dir, now: () => clock.now, ...options });
  try {
    await fn({ findings, dir, clock, thumbs: async () => (await readdir(path.join(dir, 'thumbs'))).sort() });
  } finally {
    findings.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const addFace = (findings, over) => findings.addFace(parseFace(faceBody(over)));

async function withServer(findings, fn) {
  const handle = createFindingsHandler(findings);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    handle(req, res, url.pathname.slice(FINDINGS_PREFIX.length), url);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${FINDINGS_PREFIX}`;
  const call = async (method, rel, body) => {
    const res = await fetch(base + rel, {
      method, headers: body === undefined ? {} : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };
  try {
    await fn(call);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('the angle of a face comes from where its nose sits', () => {
  assert.equal(yawOf(FRONT), 'front');
  assert.equal(yawOf(withNose(0.62, 0.6)), 'left', 'nose towards their left eye: turned to their left');
  assert.equal(yawOf(withNose(0.38, 0.6)), 'right');
  assert.equal(yawOf(withNose(0.56, 0.6)), 'front', 'a small turn is still front');
  assert.equal(yawOf(withNose(0.5, 0.45)), 'up', 'nose close to the eye line');
  assert.equal(yawOf(withNose(0.5, 0.75)), 'down', 'nose close to the mouth line');
  assert.equal(yawOf(withNose(0.7, 0.75)), 'left', 'a side turn wins over down');
  // Tilted heads: the same face rotated 30 degrees is still front.
  const turn = ([x, y]) => [0.5 + (x - 0.5) * Math.cos(0.5) - (y - 0.5) * Math.sin(0.5), 0.5 + (x - 0.5) * Math.sin(0.5) + (y - 0.5) * Math.cos(0.5)];
  assert.equal(yawOf(FRONT.map(turn)), 'front');
  assert.equal(yawOf(withNose(0.62, 0.6).map(turn)), 'left');
  for (const bad of [null, undefined, [], FRONT.slice(1), [[0.7, 0.4], [0.3, 0.4], ...FRONT.slice(2)], [[0, 0], [0, 0], [0, 0], [0, 0], [0, 0]], FRONT.map(() => ['a', 1])]) {
    assert.equal(yawOf(bad), null, JSON.stringify(bad));
  }
});

test('a face sent with landmarks is saved with them and its angle; without, the angle is unknown', async () => {
  await withFindings(async ({ findings, dir }) => {
    const { groupId } = await addFace(findings, { landmarks: withNose(0.62, 0.6) });
    await addFace(findings, { groupId, seenAt: T0 + 1000 });
    assert.throws(() => parseFace(faceBody({ landmarks: [[0, 0]] })), /landmarks/);
    assert.throws(() => parseFace(faceBody({ landmarks: FRONT.map(() => [5, 0]) })), /landmarks/);
    const g = findings.gallery({ groupId });
    assert.deepEqual(g.samples.map((s) => s.yaw), [null, 'left']);
    assert.equal(g.angles.left, 1);
    assert.equal(g.angles.unknown, 1);
    const db = new DatabaseSync(path.join(dir, 'findings.db'), { readOnly: true });
    const row = db.prepare('SELECT landmarks FROM face_samples WHERE yaw = ?').get('left');
    db.close();
    assert.deepEqual(JSON.parse(row.landmarks)[2], [0.62, 0.6]);
  });
});

test('an older database file gains the new columns and keeps its rows', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-gallery-old-'));
  try {
    const file = path.join(dir, 'findings.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE people (id INTEGER PRIMARY KEY, name TEXT NOT NULL COLLATE NOCASE UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE face_groups (id TEXT PRIMARY KEY, person_id INTEGER, label TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);
      CREATE TABLE face_samples (id INTEGER PRIMARY KEY, group_id TEXT NOT NULL, camera_key TEXT NOT NULL, camera_name TEXT, track_id INTEGER,
        seen_at INTEGER NOT NULL, size_px INTEGER NOT NULL, score REAL NOT NULL, sharpness REAL NOT NULL, embedding BLOB NOT NULL, thumb TEXT);
      INSERT INTO people VALUES (1, 'Asha', 1);
      INSERT INTO face_groups VALUES ('g_000000000001', 1, 'Face A', 1, 1);
      INSERT INTO face_samples (group_id, camera_key, seen_at, size_px, score, sharpness, embedding) VALUES ('g_000000000001', '${CAM}', 1, 50, 0.9, 50, x'00');
      PRAGMA user_version = 3;`);
    old.close();
    const db = openDatabase(file);
    const sample = db.prepare('SELECT yaw, landmarks, by_hand FROM face_samples').get();
    assert.deepEqual({ ...sample }, { yaw: null, landmarks: null, by_hand: 0 });
    assert.equal(db.prepare('SELECT cover_sample_id FROM people').get().cover_sample_id, null);
    assert.equal(db.prepare('SELECT cover_sample_id FROM face_groups').get().cover_sample_id, null);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, SCHEMA_VERSION);
    db.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('findings are kept with no time limit by default; stray pictures are still swept', async () => {
  await withFindings(async ({ findings, clock, dir, thumbs }) => {
    assert.equal(findings.days, 0);
    const old = await addFace(findings, { seenAt: T0 });
    findings.nameGroup(old.groupId, 'Old friend');
    await findings.addSighting(parseSighting(sightingBody({ firstAt: T0, lastAt: T0 })));
    const stray = path.join(dir, 'thumbs', 's-0123456789abcdef0123.jpg');
    const fresh = path.join(dir, 'thumbs', 'f-0123456789abcdef0123.jpg');
    await writeFile(stray, 'x');
    await writeFile(fresh, 'x');
    await utimes(stray, new Date(T0 - DAY_MS), new Date(T0 - DAY_MS));
    clock.now = T0 + 5 * 365 * DAY_MS;
    await utimes(fresh, new Date(clock.now - 60_000), new Date(clock.now - 60_000));
    const removed = await findings.purge();
    assert.deepEqual(removed, { faces: 0, sightings: 0, groups: 0, people: 0, strayFiles: 1 });
    assert.equal(findings.people().length, 1);
    assert.equal((await thumbs()).length, 3, 'two rows\' pictures plus the fresh stray (under 10 minutes old)');
    const stats = await findings.stats();
    assert.deepEqual([stats.retentionDays, stats.keptForever, stats.large, stats.faces, stats.sightings], [0, true, false, 1, 1]);
    assert.ok(stats.bytes > 0);
  });
});

test('removing a face picture takes its file; the last one takes its group and an emptied person', async () => {
  await withFindings(async ({ findings, thumbs }) => {
    const a = await addFace(findings);
    const b = await addFace(findings, { groupId: a.groupId, seenAt: T0 + 1000 });
    findings.nameGroup(a.groupId, 'Asha');
    await findings.addSighting(parseSighting(sightingBody({ faceGroupId: a.groupId })));
    assert.equal((await thumbs()).length, 3);
    const first = await findings.removeSample(a.sampleId);
    assert.deepEqual([first.groupRemoved, first.personRemoved], [false, false]);
    assert.equal((await thumbs()).length, 2);
    assert.equal(findings.groups()[0].lastSeenAt, T0 + 1000);
    const last = await findings.removeSample(b.sampleId);
    assert.deepEqual([last.groupRemoved, last.personRemoved], [true, true]);
    assert.deepEqual([findings.groups().length, findings.people().length], [0, 0]);
    assert.equal((await thumbs()).length, 1, 'the sighting and its picture stay');
    await assert.rejects(findings.removeSample(a.sampleId), { status: 404 });
  });
});

test('moving a face picture: to another group, to a new group, and never into a group with a face from the same picture', async () => {
  await withFindings(async ({ findings }) => {
    const a = await addFace(findings);
    const a2 = await addFace(findings, { groupId: a.groupId, seenAt: T0 + 5000 });
    const b = await addFace(findings, { embedding: vector(2), seenAt: T0 + 30 }); // same picture as a, another person
    const c = await addFace(findings, { embedding: vector(3), seenAt: T0 + 30, camera: CAM2 });

    await assert.rejects(findings.moveSample(a.sampleId, b.groupId), { status: 409 });
    const toC = await findings.moveSample(a.sampleId, c.groupId);
    assert.deepEqual([toC.groupId, toC.fromGroupId, toC.groupRemoved], [c.groupId, a.groupId, false], 'another camera is another picture');

    const solo = await findings.moveSample(a2.sampleId, null);
    assert.equal(solo.newGroup, true);
    assert.notEqual(solo.groupId, a.groupId);
    assert.equal(solo.groupRemoved, true, 'group A had no pictures left');
    assert.ok(!findings.groups().some((g) => g.id === a.groupId));
    assert.equal((await findings.moveSample(a2.sampleId, solo.groupId)).moved, false);
    await assert.rejects(findings.moveSample(999, b.groupId), { status: 404 });
    await assert.rejects(findings.moveSample(b.sampleId, 'g_000000000000'), { status: 404 });
  });
});

test('when a group empties by a move, its sightings follow the picture; a moved picture is never trimmed', async () => {
  await withFindings(async ({ findings }) => {
    const a = await addFace(findings);
    const b = await addFace(findings, { embedding: vector(2), seenAt: T0 + 10_000 });
    const s = await findings.addSighting(parseSighting(sightingBody({ faceGroupId: a.groupId })));
    await findings.moveSample(a.sampleId, b.groupId);
    assert.equal(findings.gallery({ groupId: b.groupId }).sightings[0].id, s.id);
    for (let i = 1; i <= MAX_SAMPLES + 2; i += 1) await addFace(findings, { groupId: b.groupId, seenAt: T0 + 20_000 + i * 1000, score: 0.5 });
    const kept = findings.gallery({ groupId: b.groupId }).samples;
    assert.equal(kept.length, MAX_SAMPLES);
    assert.ok(kept.some((x) => x.id === a.sampleId && x.byHand), 'placed by hand, so kept');
  });
});

test('profile pictures: chosen per group and per person, used on the cards, refused from elsewhere', async () => {
  await withFindings(async ({ findings }) => {
    const a = await addFace(findings, { score: 0.99 });
    const a2 = await addFace(findings, { groupId: a.groupId, seenAt: T0 + 1000, score: 0.5 });
    const b = await addFace(findings, { embedding: vector(2), seenAt: T0 + 3000 });
    const asha = findings.nameGroup(a.groupId, 'Asha');
    const thumbOf = (id) => findings.gallery({ groupId: a.groupId }).samples.find((s) => s.id === id).thumb;
    assert.equal(findings.groups().find((g) => g.id === a.groupId).bestThumb, thumbOf(a.sampleId), 'best score by default');

    findings.setGroupCover(a.groupId, a2.sampleId);
    const group = findings.groups().find((g) => g.id === a.groupId);
    assert.deepEqual([group.bestThumb, group.coverSampleId], [thumbOf(a2.sampleId), a2.sampleId]);
    assert.throws(() => findings.setGroupCover(a.groupId, b.sampleId), { status: 400 });
    assert.throws(() => findings.setGroupCover(a.groupId, 999), { status: 404 });
    assert.throws(() => findings.setGroupCover('g_000000000000', null), { status: 404 });

    findings.setPersonCover(asha.personId, a2.sampleId);
    assert.deepEqual([findings.people()[0].coverThumb, findings.people()[0].coverSampleId], [thumbOf(a2.sampleId), a2.sampleId]);
    assert.equal(findings.gallery({ personId: asha.personId }).coverSampleId, a2.sampleId);
    assert.throws(() => findings.setPersonCover(asha.personId, b.sampleId), { status: 400 });
    assert.throws(() => findings.setPersonCover(999, null), { status: 404 });

    await findings.moveSample(a2.sampleId, b.groupId); // the chosen picture leaves: back to the best one
    assert.equal(findings.people()[0].coverSampleId, null);
    assert.equal(findings.people()[0].coverThumb, thumbOf(a.sampleId));
    findings.setPersonCover(asha.personId, null);
  });
});

test('sightings can be linked to another face, to none, or deleted', async () => {
  await withFindings(async ({ findings, thumbs }) => {
    const a = await addFace(findings);
    const b = await addFace(findings, { embedding: vector(2), seenAt: T0 + 3000 });
    const s = await findings.addSighting(parseSighting(sightingBody({ faceGroupId: a.groupId })));
    assert.deepEqual(findings.linkSighting(s.id, b.groupId), { sightingId: s.id, faceGroupId: b.groupId });
    assert.equal(findings.gallery({ groupId: b.groupId }).sightings.length, 1);
    findings.linkSighting(s.id, null);
    assert.equal(findings.gallery({ groupId: b.groupId }).sightings.length, 0);
    assert.throws(() => findings.linkSighting(s.id, 'g_000000000000'), { status: 404 });
    assert.throws(() => findings.linkSighting(999, null), { status: 404 });
    assert.equal((await thumbs()).length, 3);
    await findings.removeSighting(s.id);
    assert.equal((await thumbs()).length, 2);
    await assert.rejects(findings.removeSighting(s.id), { status: 404 });
  });
});

test('a person\'s gallery holds every face picture of all their groups, likeness to the group, and their sightings', async () => {
  await withFindings(async ({ findings }) => {
    const a = await addFace(findings, { landmarks: FRONT });
    await addFace(findings, { groupId: a.groupId, seenAt: T0 + 1000, landmarks: withNose(0.38, 0.6) });
    const b = await addFace(findings, { embedding: vector(2), seenAt: T0 + 2000, camera: CAM2, cameraName: 'Yard' });
    const asha = findings.nameGroup(a.groupId, 'Asha');
    findings.nameGroup(b.groupId, 'Asha');
    await findings.addSighting(parseSighting(sightingBody({ faceGroupId: b.groupId, colors: { upper: [{ rgb: [200, 0, 0], share: 0.8 }] } })));
    const g = findings.gallery({ personId: asha.personId });
    assert.deepEqual([g.kind, g.name, g.groups.length, g.samples.length, g.sightings.length, g.moreSightings], ['person', 'Asha', 2, 3, 1, false]);
    assert.deepEqual([g.angles.front, g.angles.right, g.angles.left, g.angles.unknown], [1, 1, 0, 1]);
    assert.equal(g.samples.find((s) => s.groupId === b.groupId).similarity, null, 'alone in its group');
    assert.equal(g.samples.find((s) => s.groupId === a.groupId).similarity, 1);
    assert.deepEqual(g.sightings[0].colors.upper[0].rgb, [200, 0, 0]);
    assert.ok(!('embedding' in g.samples[0]));
    assert.throws(() => findings.gallery({ personId: 999 }), { status: 404 });
    assert.throws(() => findings.gallery({ groupId: 'g_000000000000' }), { status: 404 });
  });
});

test('the gallery HTTP endpoints answer in the envelope, with 404s, 400s and the same-picture 409', async () => {
  await withFindings(async ({ findings }) => {
    await withServer(findings, async (call) => {
      const a = (await call('POST', 'faces', faceBody({ landmarks: FRONT }))).body.data;
      const b = (await call('POST', 'faces', faceBody({ embedding: vector(2), seenAt: T0 + 20 }))).body.data;
      const s = (await call('POST', 'sightings', sightingBody({ faceGroupId: a.groupId }))).body.data;

      const gallery = await call('GET', `gallery/group/${a.groupId}`);
      assert.deepEqual([gallery.status, gallery.body.success, gallery.body.data.samples[0].yaw], [200, true, 'front']);
      assert.equal((await call('GET', 'gallery/group/g_000000000000')).status, 404);
      assert.equal((await call('GET', 'gallery/person/12')).status, 404);
      assert.equal((await call('GET', 'gallery/person/x')).status, 404);

      const clash = await call('PUT', `samples/${a.sampleId}`, { groupId: b.groupId });
      assert.equal(clash.status, 409);
      assert.match(clash.body.error, /same moment/);
      assert.equal((await call('PUT', `samples/${a.sampleId}`, { groupId: 'nope' })).status, 400);
      assert.equal((await call('PUT', `samples/${a.sampleId}`, {})).status, 400);
      assert.equal((await call('PUT', 'samples/999', { groupId: null })).status, 404);
      const moved = await call('PUT', `samples/${b.sampleId}`, { groupId: null });
      assert.deepEqual([moved.status, moved.body.data.newGroup], [200, true]);

      assert.equal((await call('PUT', `groups/${a.groupId}`, { coverSampleId: a.sampleId })).status, 200);
      assert.equal((await call('PUT', `groups/${a.groupId}`, { coverSampleId: b.sampleId })).status, 400);
      assert.equal((await call('PUT', `groups/${a.groupId}`, { coverSampleId: 'x' })).status, 400);
      const named = (await call('PUT', `groups/${a.groupId}`, { name: 'Asha' })).body.data;
      assert.equal((await call('PUT', `people/${named.personId}`, { coverSampleId: a.sampleId })).status, 200);
      assert.equal((await call('PUT', `people/${named.personId}`, { coverSampleId: 999 })).status, 404);
      assert.equal((await call('GET', `gallery/person/${named.personId}`)).body.data.coverSampleId, a.sampleId);

      assert.equal((await call('PUT', `sightings/${s.id}`, { faceGroupId: null })).status, 200);
      assert.equal((await call('PUT', `sightings/${s.id}`, { faceGroupId: 'g_000000000000' })).status, 404);
      assert.equal((await call('PUT', `sightings/${s.id}`, { other: 1 })).status, 400);
      assert.equal((await call('PUT', 'sightings/999', { faceGroupId: null })).status, 404);
      assert.equal((await call('DELETE', `sightings/${s.id}`)).status, 200);
      assert.equal((await call('DELETE', `sightings/${s.id}`)).status, 404);

      assert.equal((await call('DELETE', `samples/${a.sampleId}`)).body.data.groupRemoved, true);
      assert.equal((await call('DELETE', `samples/${a.sampleId}`)).status, 404);
      assert.equal((await call('DELETE', 'samples/0')).status, 404);
      assert.equal((await call('PATCH', 'samples/1')).status, 405);
    });
  });
});
