import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cameraBoard, MAX_PROBLEMS, OVERVIEW_MAX_AGE_MS, overviewsToLoad, problemList, recorderRows, siteSummary, storageOf,
} from '../public/js/home-model.js';

const nvrA = Object.freeze({ id: 'aaaaaaaa', name: 'Main office' });
const nvrB = Object.freeze({ id: 'bbbbbbbb', name: 'Warehouse' });
const cam = (cameraNo, online, name = `Cam ${cameraNo}`) => ({ cameraNo, online, name });

const base = (patch = {}) => ({
  nvrs: [nvrA, nvrB], nvrsLoaded: true,
  cameras: { [nvrA.id]: [cam(1, true), cam(2, false, 'Gate')], [nvrB.id]: [cam(1, true)] },
  health: { [nvrA.id]: { status: 'online' }, [nvrB.id]: { status: 'online' } },
  overview: {},
  ...patch,
});

test('siteSummary says how many cameras send video, or which recorders do not answer', () => {
  assert.deepEqual(siteSummary(base()), { tone: 'warn', text: '2 of 3 cameras are sending video' });
  const allGood = base({ cameras: { [nvrA.id]: [cam(1, true)], [nvrB.id]: [cam(1, true)] } });
  assert.deepEqual(siteSummary(allGood), { tone: 'online', text: 'All 2 cameras are sending video' });
  const down = base({ health: { [nvrA.id]: { status: 'offline' }, [nvrB.id]: { status: 'online' } } });
  assert.deepEqual(siteSummary(down), { tone: 'offline', text: '1 of 2 recorders is not responding' });
  assert.equal(siteSummary(base({ nvrsLoaded: false })).tone, 'checking');
  assert.equal(siteSummary(base({ nvrs: [] })).text, 'No recorders yet');
});

test('recorderRows gives each recorder its state, working cameras and storage', () => {
  // Arrange
  const s = base({ overview: { [nvrA.id]: { state: 'ready', data: { disks: [{ capacityBytes: 4e12, freeBytes: 1e12, healthy: true }] } } } });

  // Act
  const [a, b] = recorderRows(s);

  // Assert
  assert.equal(a.name, 'Main office');
  assert.equal(a.tone, 'warn');
  assert.deepEqual([a.working, a.total], [1, 2]);
  assert.deepEqual(a.storage, { kind: 'disks', usedBytes: 3e12, capacityBytes: 4e12, healthy: true, disks: 1 });
  assert.equal(b.tone, 'online');
  assert.deepEqual(b.storage, { kind: 'unknown' });
});

test('storageOf tells a missing disk from a recorder user who may not read disks', () => {
  assert.deepEqual(storageOf(undefined), { kind: 'unknown' });
  assert.deepEqual(storageOf({ data: { disks: null } }), { kind: 'hidden' });
  assert.deepEqual(storageOf({ data: { disks: [] } }), { kind: 'none' });
  const unknownFree = storageOf({ data: { disks: [{ capacityBytes: 2e12, freeBytes: null, healthy: false }] } });
  assert.equal(unknownFree.usedBytes, null);
  assert.equal(unknownFree.healthy, false);
});

test('problemList puts recorders that do not answer first, and leaves out their cameras', () => {
  // Arrange
  const s = base({ health: { [nvrA.id]: { status: 'online' }, [nvrB.id]: { status: 'auth' } } });

  // Act
  const { items, more } = problemList(s);

  // Assert
  assert.deepEqual(items.map((i) => [i.kind, i.name]), [['recorder', 'Warehouse'], ['camera', 'Gate']]);
  assert.equal(items[0].text, 'Wrong password');
  assert.equal(items[1].recorder, 'Main office');
  assert.equal(more, 0);
});

test('problemList lists at most a few problems and counts the rest', () => {
  const many = Array.from({ length: MAX_PROBLEMS + 3 }, (_, i) => cam(i + 1, false));
  const { items, more } = problemList(base({ cameras: { [nvrA.id]: many, [nvrB.id]: [] } }));
  assert.equal(items.length, MAX_PROBLEMS);
  assert.equal(more, 3);
});

test('overviewsToLoad asks only answering recorders, rarely, and never twice at once', () => {
  // Arrange
  const now = 10 * OVERVIEW_MAX_AGE_MS;
  const s = base({
    nvrs: [nvrA, nvrB, { id: 'cccccccc', name: 'Door camera', deviceKind: 'camera' }],
    health: { [nvrA.id]: { status: 'online' }, [nvrB.id]: { status: 'offline' }, cccccccc: { status: 'online' } },
  });

  // Act / Assert
  assert.deepEqual(overviewsToLoad(s, {}, now), [nvrA.id]);
  assert.deepEqual(overviewsToLoad(s, { [nvrA.id]: now - 1000 }, now), [], 'asked a moment ago');
  assert.deepEqual(overviewsToLoad(s, { [nvrA.id]: now - OVERVIEW_MAX_AGE_MS - 1 }, now), [nvrA.id], 'asked long ago');
  const loading = { ...s, overview: { [nvrA.id]: { state: 'loading' } } };
  assert.deepEqual(overviewsToLoad(loading, {}, now), []);
  const readElsewhere = { ...s, overview: { [nvrA.id]: { state: 'ready', data: {} } } };
  assert.deepEqual(overviewsToLoad(readElsewhere, {}, now), [], 'details already read count as recent');
});

test('cameraBoard lists every camera by recorder, and marks the cameras of a silent recorder unknown', () => {
  // Arrange
  const s = base({ health: { [nvrA.id]: { status: 'online' }, [nvrB.id]: { status: 'offline' } } });

  // Act
  const [a, b] = cameraBoard(s);

  // Assert
  assert.deepEqual(a, {
    id: nvrA.id, name: 'Main office', down: false,
    cameras: [{ cameraNo: 1, name: 'Cam 1', tone: 'online' }, { cameraNo: 2, name: 'Gate', tone: 'warn' }],
  });
  assert.equal(b.down, true);
  assert.deepEqual(b.cameras.map((c) => c.tone), ['checking']);
});

test('cameraBoard leaves out single cameras and recorders whose cameras are not loaded yet', () => {
  const single = Object.freeze({ id: 'cccccccc', name: 'Door', deviceKind: 'camera' });
  const s = base({ nvrs: [nvrA, nvrB, single], cameras: { [nvrA.id]: [cam(1, true)], [single.id]: [cam(1, true)] } });
  assert.deepEqual(cameraBoard(s).map((g) => g.id), [nvrA.id]);
});
