import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createFindings, DAY_MS, faceLetters, MAX_SAMPLES, retentionDays } from '../tools/lab/findings-db.js';
import { createFindingsHandler, FINDINGS_PREFIX } from '../tools/lab/findings-routes.js';
import { isThumbName } from '../tools/lab/findings-thumbs.js';
import { parseFace, parseSighting, parseTimelineQuery } from '../tools/lab/findings-validate.js';

const T0 = Date.UTC(2026, 11, 20, 12, 0, 0);
const CAM = '1a2b3c4d:3';
const CAM2 = '1a2b3c4d:7';
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
const JPEG_B64 = JPEG.toString('base64');
const vector = (seed = 1) => Array.from({ length: 128 }, (_, i) => Math.sin(i * seed) / 10);

const faceBody = (over = {}) => ({
  groupId: null, camera: CAM, cameraName: 'Office entry', seenAt: T0, sizePx: 64, score: 0.9, sharpness: 120,
  embedding: vector(), thumb: JPEG_B64, ...over,
});
const sightingBody = (over = {}) => ({
  camera: CAM, cameraName: 'Office entry', trackId: 4, label: 'person', firstAt: T0, lastAt: T0 + 2000, score: 0.7,
  box: { x: 0.1, y: 0.2, w: 0.2, h: 0.5 }, thumb: JPEG_B64, ...over,
});
const query = (q = {}) => parseTimelineQuery(new URLSearchParams(q));

/** A findings store in a fresh temp folder with a settable clock; closed and removed afterwards. */
async function withFindings(fn, { days = 14 } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'lab-findings-'));
  const clock = { now: T0 };
  const findings = createFindings({ dir, days, now: () => clock.now });
  try {
    await fn({ findings, dir, clock, thumbs: async () => (await readdir(path.join(dir, 'thumbs'))).sort() });
  } finally {
    findings.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const addFace = (findings, over) => findings.addFace(parseFace(faceBody(over)));

test('creating the store makes the database, its tables and the thumbs folder', async () => {
  await withFindings(async ({ dir }) => {
    assert.ok(existsSync(path.join(dir, 'findings.db')));
    assert.ok(existsSync(path.join(dir, 'thumbs')));
    const db = new DatabaseSync(path.join(dir, 'findings.db'), { readOnly: true });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
    const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name NOT LIKE 'sqlite_%'").all().length;
    db.close();
    for (const t of ['face_groups', 'face_samples', 'people', 'sightings']) assert.ok(tables.includes(t), t);
    assert.ok(indexes >= 8);
  });
});

test('validation rejects bad embeddings, camera keys and thumbs', () => {
  assert.throws(() => parseFace(faceBody({ embedding: vector().slice(1) })), /128 numbers/);
  assert.throws(() => parseFace(faceBody({ embedding: [...vector().slice(1), Number.NaN] })), /finite/);
  assert.throws(() => parseFace(faceBody({ embedding: [...vector().slice(1), '1'] })), /finite/);
  assert.throws(() => parseFace(faceBody({ embedding: 'nope' })), /128 numbers/);
  for (const camera of ['1A2B3C4D:3', '1a2b3c4d', '1a2b3c4d:1234', '../x:1', 3]) {
    assert.throws(() => parseFace(faceBody({ camera })), /camera/, String(camera));
  }
  assert.throws(() => parseFace(faceBody({ thumb: Buffer.from('GIF89a......').toString('base64') })), /not a JPEG/);
  const big = Buffer.concat([JPEG, Buffer.alloc(300 * 1024)]).toString('base64');
  assert.throws(() => parseFace(faceBody({ thumb: big })), /larger than 300 KB/);
  assert.throws(() => parseFace(faceBody({ thumb: 'not base64!' })), /not base64/);
  assert.throws(() => parseFace(faceBody({ score: 2 })), /score/);
  assert.throws(() => parseFace(faceBody({ seenAt: 'yesterday' })), /seenAt/);
  assert.throws(() => parseFace(faceBody({ groupId: "g_1'; DROP TABLE people;--" })), /face group id/);
  assert.throws(() => parseFace(faceBody({ cameraName: 'x'.repeat(81) })), /longer than 80/);
  assert.throws(() => parseSighting(sightingBody({ lastAt: T0 - 1 })), /before firstAt/);
  assert.throws(() => parseSighting(sightingBody({ box: { x: 0, y: 0, w: 2, h: 1 } })), /box.w/);
  assert.throws(() => query({ limit: '501' }), /limit/);
  assert.equal(parseFace(faceBody({ thumb: `data:image/jpeg;base64,${JPEG_B64}` })).thumb.length, JPEG.length);
  assert.equal(parseFace(faceBody({ thumb: null })).thumb, null);
});

test('a face without a group starts one; naming, merging and forgetting groups', async () => {
  await withFindings(async ({ findings, thumbs }) => {
    const { groupId: a } = await addFace(findings);
    const { groupId: b } = await addFace(findings, { embedding: vector(2), camera: CAM2, cameraName: 'Yard' });
    assert.match(a, /^g_[a-f0-9]{12}$/);
    assert.notEqual(a, b);
    await addFace(findings, { groupId: a, seenAt: T0 + 5000 });
    await assert.rejects(addFace(findings, { groupId: 'g_000000000000' }), { status: 404 });
    assert.equal((await thumbs()).length, 3, 'the rejected face left no picture behind');

    let groups = findings.groups();
    const ga = groups.find((g) => g.id === a);
    assert.deepEqual([ga.label, ga.samples, ga.lastSeenAt, ga.embeddings.length, ga.embeddings[0].length], ['Face A', 2, T0 + 5000, 2, 128]);
    assert.ok(Math.abs(ga.embeddings[0][5] - vector()[5]) < 1e-6);
    assert.match(ga.bestThumb, /^\/lab-findings\/thumbs\/f-[a-f0-9]{20}\.jpg$/);
    assert.equal(groups.find((g) => g.id === b).label, 'Face B');

    const named = findings.nameGroup(a, 'Asha');
    assert.equal(named.name, 'Asha');
    assert.equal(findings.nameGroup(b, 'asha').personId, named.personId, 'same name, any case: same person');
    assert.deepEqual(findings.people().map((p) => [p.name, p.groups]), [['Asha', 2]]);

    findings.nameGroup(b, 'Ravi');
    assert.deepEqual(findings.people().map((p) => p.name), ['Asha', 'Ravi']);
    const merged = findings.attachGroup(b, named.personId);
    assert.equal(merged.name, 'Asha');
    assert.deepEqual(findings.people().map((p) => p.name), ['Asha'], 'Ravi had no faces left');
    assert.throws(() => findings.attachGroup(b, 999), { status: 404 });

    await findings.forgetGroup(b);
    assert.equal((await thumbs()).length, 2, 'group B\'s picture is gone');
    await findings.forgetPerson(named.personId);
    assert.deepEqual(findings.groups(), []);
    assert.deepEqual(findings.people(), []);
    assert.deepEqual(await thumbs(), []);
    await assert.rejects(findings.forgetGroup(a), { status: 404 });
  });
});

test('renaming a person to a name in use joins the two', async () => {
  await withFindings(async ({ findings }) => {
    const { groupId: a } = await addFace(findings);
    const { groupId: b } = await addFace(findings, { embedding: vector(3) });
    const asha = findings.nameGroup(a, 'Asha');
    const typo = findings.nameGroup(b, 'Ahsa');
    assert.equal(findings.renamePerson(typo.personId, 'Asha').personId, asha.personId);
    assert.deepEqual(findings.people().map((p) => [p.name, p.groups]), [['Asha', 2]]);
    assert.equal(findings.renamePerson(asha.personId, 'ASHA K').name, 'ASHA K');
  });
});

test(`a face group keeps at most ${MAX_SAMPLES} samples, dropping the oldest but never the best`, async () => {
  await withFindings(async ({ findings, thumbs }) => {
    const { groupId } = await addFace(findings, { score: 0.99 }); // the best, and the oldest
    for (let i = 1; i < MAX_SAMPLES; i += 1) await addFace(findings, { groupId, seenAt: T0 + i * 1000, score: 0.5 });
    assert.equal((await thumbs()).length, MAX_SAMPLES);
    const bestThumb = findings.groups()[0].bestThumb;
    await addFace(findings, { groupId, seenAt: T0 + 99_000, score: 0.6 });
    await addFace(findings, { groupId, seenAt: T0 + 100_000, score: 0.6 });
    const [group] = findings.groups();
    assert.equal(group.samples, MAX_SAMPLES);
    assert.equal(group.bestThumb, bestThumb, 'the best sample stays');
    assert.equal((await thumbs()).length, MAX_SAMPLES, 'dropped samples took their pictures with them');
    const kept = findings.timeline(query({ group: groupId, limit: '500' })).items.map((i) => i.at);
    assert.ok(kept.includes(T0), 'best kept');
    assert.ok(!kept.includes(T0 + 1000) && !kept.includes(T0 + 2000), 'the two oldest others dropped');
  });
});

test('a sighting is extended by later reports of the same track and visit', async () => {
  await withFindings(async ({ findings, thumbs }) => {
    const first = await findings.addSighting(parseSighting(sightingBody()));
    const again = await findings.addSighting(parseSighting(sightingBody({ lastAt: T0 + 9000, score: 0.95, box: { x: 0.3, y: 0.2, w: 0.2, h: 0.5 } })));
    await findings.addSighting(parseSighting(sightingBody({ lastAt: T0 + 4000, score: 0.2 })));
    assert.equal(again.id, first.id);
    const { items } = findings.timeline(query());
    assert.equal(items.length, 1);
    assert.deepEqual([items[0].firstAt, items[0].lastAt, items[0].score, items[0].box.x], [T0, T0 + 9000, 0.95, 0.3]);
    assert.equal((await thumbs()).length, 1, 'only the best picture is kept');

    const { groupId } = await addFace(findings, { trackId: 4, seenAt: T0 + 3000 });
    assert.equal(findings.timeline(query()).items.find((i) => i.kind === 'sighting').groupId, groupId, 'the face links the track');
  });
});

test('the timeline filters by time, camera, group and person, newest first, in pages', async () => {
  await withFindings(async ({ findings }) => {
    const { groupId: a } = await addFace(findings, { seenAt: T0 + 1000 });
    const { groupId: b } = await addFace(findings, { seenAt: T0 + 2000, camera: CAM2, embedding: vector(4) });
    await findings.addSighting(parseSighting(sightingBody({ trackId: 1, firstAt: T0, lastAt: T0 + 500, faceGroupId: a })));
    await findings.addSighting(parseSighting(sightingBody({ trackId: 2, camera: CAM2, firstAt: T0 + DAY_MS, lastAt: T0 + DAY_MS })));
    const asha = findings.nameGroup(a, 'Asha');

    assert.deepEqual(findings.timeline(query()).items.map((i) => i.at), [T0 + DAY_MS, T0 + 2000, T0 + 1000, T0 + 500]);
    assert.equal(findings.timeline(query({ camera: CAM2 })).items.length, 2);
    assert.deepEqual(findings.timeline(query({ group: b })).items.map((i) => i.kind), ['face']);
    const mine = findings.timeline(query({ person: String(asha.personId) })).items;
    assert.deepEqual(mine.map((i) => [i.kind, i.personName]), [['face', 'Asha'], ['sighting', 'Asha']]);
    assert.equal(findings.timeline(query({ from: String(T0 + DAY_MS - 1) })).items.length, 1);
    assert.equal(findings.timeline(query({ to: String(T0 + 1500) })).items.length, 2);

    const page1 = findings.timeline(query({ limit: '3' }));
    assert.equal(page1.items.length, 3);
    assert.equal(page1.nextOffset, 3);
    const page2 = findings.timeline(query({ limit: '3', offset: '3' }));
    assert.deepEqual([page2.items.length, page2.nextOffset], [1, null]);
  });
});

test('retention deletes rows and pictures older than the limit, and stray pictures', async () => {
  await withFindings(async ({ findings, clock, dir, thumbs }) => {
    const old = await addFace(findings, { seenAt: T0 });
    findings.nameGroup(old.groupId, 'Old visitor');
    await findings.addSighting(parseSighting(sightingBody({ firstAt: T0, lastAt: T0 })));
    const recent = await addFace(findings, { seenAt: T0 + 2 * DAY_MS, embedding: vector(5) });
    const stray = path.join(dir, 'thumbs', 's-0123456789abcdef0123.jpg');
    await writeFile(stray, JPEG);
    await utimes(stray, new Date(T0 - DAY_MS), new Date(T0 - DAY_MS));

    clock.now = T0 + 3 * DAY_MS;
    const removed = await findings.purge();
    assert.deepEqual(removed, { faces: 1, sightings: 1, groups: 1, people: 1, strayFiles: 1 });
    assert.deepEqual(findings.groups().map((g) => g.id), [recent.groupId]);
    assert.deepEqual(findings.people(), []);
    assert.equal((await thumbs()).length, 1);
    const stats = await findings.stats();
    assert.deepEqual([stats.groups, stats.faces, stats.sightings, stats.oldest, stats.retentionDays], [1, 1, 0, T0 + 2 * DAY_MS, 2]);
    assert.ok(stats.bytes > 0);
  }, { days: 2 });
});

test('retention days come from LAB_FINDINGS_DAYS when sensible, else no limit; face letters run on past Z', () => {
  assert.equal(retentionDays({}), 0, 'kept with no time limit by default');
  assert.equal(retentionDays({ LAB_FINDINGS_DAYS: '3' }), 3);
  assert.equal(retentionDays({ LAB_FINDINGS_DAYS: '0' }), 0);
  assert.equal(retentionDays({ LAB_FINDINGS_DAYS: 'lots' }), 0);
  assert.equal(retentionDays({ LAB_FINDINGS_DAYS: '3650' }), 3650);
  assert.deepEqual([1, 26, 27, 52, 53].map(faceLetters), ['A', 'Z', 'AA', 'AZ', 'BA']);
});

/** Runs the handler on a real local server and calls it. */
async function withServer(findings, fn) {
  const handle = createFindingsHandler(findings);
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://local');
    handle(req, res, url.pathname.slice(FINDINGS_PREFIX.length), url);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}${FINDINGS_PREFIX}`;
  const call = async (method, rel, body, headers = {}) => {
    const res = await fetch(base + rel, {
      method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, body: type.startsWith('application/json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  call.base = base;
  try {
    await fn(call);
  } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
}

test('the HTTP endpoints save, list, name and serve, in the JSON envelope', async () => {
  await withFindings(async ({ findings }) => {
    await withServer(findings, async (call) => {
      const made = await call('POST', 'faces', faceBody());
      assert.equal(made.status, 201);
      const { groupId } = made.body.data;
      assert.equal((await call('POST', 'sightings', sightingBody({ faceGroupId: groupId }))).status, 201);
      const named = await call('PUT', `groups/${groupId}`, { name: 'Asha' });
      assert.deepEqual([named.status, named.body.data.name], [200, 'Asha']);
      const groups = await call('GET', 'groups?embeddings=0');
      assert.equal(groups.body.data[0].embeddings, undefined);
      const pic = await call('GET', groups.body.data[0].bestThumb.slice(FINDINGS_PREFIX.length));
      assert.deepEqual([pic.status, pic.type, pic.body.equals(JPEG)], [200, 'image/jpeg', true]);
      const people = await call('GET', 'people');
      assert.equal(people.body.data[0].name, 'Asha');
      assert.equal((await call('GET', `timeline?person=${people.body.data[0].id}`)).body.data.items.length, 2);
      const stats = await call('GET', 'stats');
      assert.deepEqual([stats.body.data.faces, stats.body.data.sightings, stats.body.data.cameras[0].key], [1, 1, CAM]);
      assert.equal((await call('DELETE', `people/${people.body.data[0].id}`)).status, 200);
      assert.equal((await call('GET', 'stats')).body.data.sightings, 0, 'forgetting a person removes their sightings');
    });
  });
});

/** fetch() will not send another Host header, so this uses http.request. */
function statusWithHost(base, rel, host) {
  return new Promise((resolve, reject) => {
    http.get(base + rel, { headers: { host } }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject);
  });
}

test('the HTTP endpoints refuse bad input, path tricks and other sites', async () => {
  await withFindings(async ({ findings }) => {
    await withServer(findings, async (call) => {
      const bad = await call('POST', 'faces', faceBody({ embedding: [1, 2, 3] }));
      assert.deepEqual([bad.status, bad.body.success, bad.body.data], [400, false, null]);
      assert.match(bad.body.error, /128 numbers/);
      assert.equal((await call('POST', 'faces', '{oops')).status, 400);
      assert.equal((await call('POST', 'faces', faceBody(), { 'content-type': 'text/plain' })).status, 415);
      assert.equal((await call('POST', 'faces', faceBody(), { origin: 'http://evil.example' })).status, 403);
      assert.equal(await statusWithHost(call.base, 'stats', 'evil.example'), 403, 'a rebound DNS name is refused');
      const huge = await call('POST', 'faces', JSON.stringify({ pad: 'x'.repeat(600 * 1024) }));
      assert.equal(huge.status, 413);
      for (const name of ['..%2f..%2fpackage.json', '..%5Cfindings.db', 'f-0123456789abcdef0123.png', '%2e%2e/findings.db', 'f-0123456789abcdef0123.jpg']) {
        const res = await call('GET', `thumbs/${name}`);
        assert.equal(res.status, 404, name);
        assert.equal(res.body.success, false, name);
      }
      assert.equal((await call('PUT', 'groups/g_000000000000', { name: 'X' })).status, 404);
      assert.equal((await call('PUT', 'groups/g_000000000000', { colour: 'red' })).status, 400);
      assert.equal((await call('DELETE', 'groups/nope')).status, 404);
      assert.equal((await call('PATCH', 'groups')).status, 405);
      assert.equal((await call('GET', 'timeline?camera=..%2Fx')).status, 400);
    });
  });
});

test('thumb names are only the ones the server makes', () => {
  assert.equal(isThumbName('f-0123456789abcdef0123.jpg'), true);
  for (const bad of ['../f-0123456789abcdef0123.jpg', 'f-0123456789abcdef0123.jpg/..', 'x-0123456789abcdef0123.jpg', 'f-0123.jpg', '', null]) {
    assert.equal(isThumbName(bad), false, String(bad));
  }
});
