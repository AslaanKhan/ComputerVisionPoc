import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LAB_STATS_URL, detectLab, labPresenceFrom, loadToday, startOfDay, todayCounts, watchRows,
} from '../public/js/lab-presence.js';

const STATS = Object.freeze({ people: 0, groups: 14, faces: 31, sightings: 101, cameras: [] });
const fakeFetch = (status, body) => async () => ({
  status, ok: status >= 200 && status < 300,
  json: async () => { if (body === undefined) throw new SyntaxError('not JSON'); return body; },
});

test('labPresenceFrom: the lab server with its findings database is present, with its counts', () => {
  const result = labPresenceFrom(200, { success: true, data: STATS, error: null });
  assert.deepEqual(result, { present: true, stats: STATS });
});

test('labPresenceFrom: the lab server without a database is still present, without counts', () => {
  const result = labPresenceFrom(503, { success: false, data: null, error: 'The findings database is not available' });
  assert.deepEqual(result, { present: true, stats: null });
});

test('labPresenceFrom: any other server is not the lab', () => {
  const cases = [
    [404, { success: false, data: null, error: 'Not found' }], // the app's own API envelope
    [404, null], // a page, not JSON
    [200, '<!doctype html>'], // a page served for every address
    [200, { success: true, data: { faces: 'many' } }], // not the lab's counts
    [200, { ok: true }], // some other JSON
    [500, { success: false }],
  ];
  cases.forEach(([status, body]) => assert.equal(labPresenceFrom(status, body).present, false, JSON.stringify(body)));
});

test('detectLab asks the site root and reads the answer', async () => {
  // Arrange
  let asked = '';
  const fetchFn = async (url) => { asked = url; return fakeFetch(200, { success: true, data: STATS })(); };

  // Act
  const result = await detectLab(fetchFn);

  // Assert
  assert.equal(asked, LAB_STATS_URL);
  assert.ok(LAB_STATS_URL.startsWith('/'), 'at the site root, not under the app path');
  assert.equal(result.present, true);
});

test('detectLab says absent when the request fails or the answer is not JSON', async () => {
  assert.equal((await detectLab(async () => { throw new TypeError('network'); })).present, false);
  assert.equal((await detectLab(fakeFetch(200, undefined))).present, false);
  assert.equal((await detectLab(fakeFetch(404, undefined))).present, false);
});

test('startOfDay is local midnight', () => {
  const now = new Date(2026, 11, 21, 15, 42, 7).getTime();
  assert.equal(startOfDay(now), new Date(2026, 11, 21).getTime());
});

test('todayCounts counts people, faces and other things, and the cameras that saw them', () => {
  // Arrange
  const items = [
    { kind: 'sighting', label: 'person', camera: 'a:1' },
    { kind: 'sighting', label: 'person', camera: 'a:16' },
    { kind: 'face', label: 'face', camera: 'a:1' },
    { kind: 'sighting', label: 'car', camera: 'a:2' },
  ];

  // Act
  const counts = todayCounts(items, true);

  // Assert
  assert.deepEqual(counts, { people: 2, faces: 1, other: 1, cameras: 3, more: true });
  assert.deepEqual(todayCounts(null), { people: 0, faces: 0, other: 0, cameras: 0, more: false });
});

test('loadToday asks for findings since midnight and says when there were more', async () => {
  // Arrange
  let asked = '';
  const now = new Date(2026, 11, 21, 9, 0).getTime();
  const fetchFn = async (url) => {
    asked = url;
    return fakeFetch(200, { success: true, data: { items: [{ kind: 'face' }], nextOffset: 500 } })();
  };

  // Act
  const counts = await loadToday(fetchFn, now);

  // Assert
  assert.ok(asked.includes(`from=${new Date(2026, 11, 21).getTime()}`));
  assert.equal(counts.faces, 1);
  assert.equal(counts.more, true);
});

test('watchRows says in plain words what each watched camera is doing', () => {
  // Arrange
  const status = {
    cameras: [
      { name: 'Service area', recording: { state: 'recording' }, lab: { state: 'running' } },
      { name: 'Office Entry', recording: { state: 'waiting' }, lab: { state: 'running' } },
      { name: 'Gate', recording: { state: 'recording' }, lab: { state: 'no-video' } },
      { camera: 'x:3', recording: null, lab: null },
    ],
  };

  // Act
  const rows = watchRows(status);

  // Assert
  assert.deepEqual(rows.map((r) => r.tone), ['online', 'warn', 'offline', 'warn']);
  assert.equal(rows[0].label, 'Recording · lab running');
  assert.equal(rows[1].label, 'Reconnecting · lab running');
  assert.equal(rows[3].name, 'x:3');
  assert.deepEqual(watchRows(null), []);
});
