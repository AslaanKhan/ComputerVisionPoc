import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createViewStore, MAX_VIEWS, stampViews, validateViews } from '../src/views.js';

const silentLogger = { info() {}, warn() {}, error() {} };
const tile = (cameraNo, nvrId = '0a1b2c3d') => ({ nvrId, cameraNo });
const view = (overrides = {}) => ({
  id: 'front-desk', name: 'Front desk', layout: 4, tiles: [tile(1), tile(2), null, tile(3, 'ffffffff')], ...overrides,
});
const tempFile = async () => path.join(await mkdtemp(path.join(tmpdir(), 'nvr-views-')), 'views.json');

test('validateViews accepts a good list and an empty list', () => {
  const result = validateViews({ views: [view(), view({ id: 'one', name: ' Gate only ', layout: 1, tiles: [tile(7)] })] });
  assert.ok(result.ok);
  assert.equal(result.value.length, 2);
  assert.equal(result.value[1].name, 'Gate only', 'names are trimmed');
  assert.ok(Object.isFrozen(result.value[0].tiles));
  assert.deepEqual(validateViews({ views: [] }), { ok: true, value: [] });
});

test('validateViews ignores a client-sent updatedAt (the server sets it)', () => {
  const result = validateViews({ views: [view({ updatedAt: '2000-01-01T00:00:00.000Z' })] });
  assert.ok(result.ok);
});

test('validateViews rejects bad ids, names, layouts, tile counts and tiles', () => {
  const cases = [
    [{ views: [view({ id: 'Front Desk' })] }, /views\.0\.id/],
    [{ views: [view({ id: '' })] }, /views\.0\.id/],
    [{ views: [view({ id: 'a'.repeat(41) })] }, /views\.0\.id/],
    [{ views: [view({ name: '   ' })] }, /views\.0\.name/],
    [{ views: [view({ name: 'x'.repeat(41) })] }, /views\.0\.name/],
    [{ views: [view({ name: '<b>hi</b>' })] }, /views\.0\.name/],
    [{ views: [view({ layout: 6, tiles: Array(6).fill(null) })] }, /views\.0\.layout/],
    [{ views: [view({ tiles: [null] })] }, /views\.0\.tiles/],
    [{ views: [view({ tiles: [tile(0), null, null, null] })] }, /views\.0\.tiles\.0\.cameraNo/],
    [{ views: [view({ tiles: [tile(257), null, null, null] })] }, /cameraNo/],
    [{ views: [view({ tiles: [tile(1.5), null, null, null] })] }, /cameraNo/],
    [{ views: [view({ tiles: [tile(1, 'XYZ'), null, null, null] })] }, /nvrId/],
    [{ views: [view({ tiles: [{ ...tile(1), extra: 1 }, null, null, null] })] }, /views\.0\.tiles\.0/],
    [{ views: [view(), view()] }, /own id/],
    [{ views: [view({ extra: true })] }, /views\.0/],
    [{ views: 'nope' }, /views/],
    [{}, /views/],
    [null, /views/],
    [{ views: [], other: 1 }, /input|other/],
  ];
  for (const [input, pattern] of cases) {
    const result = validateViews(input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.errors.join('\n'), pattern, JSON.stringify(input));
  }
});

test(`validateViews allows at most ${MAX_VIEWS} views`, () => {
  const many = (n) => Array.from({ length: n }, (_, i) => view({ id: `v${i}`, name: `View ${i}` }));
  assert.ok(validateViews({ views: many(MAX_VIEWS) }).ok);
  assert.equal(validateViews({ views: many(MAX_VIEWS + 1) }).ok, false);
});

test('stampViews keeps updatedAt for unchanged views and refreshes changed or new ones', () => {
  const previous = [{ ...view(), updatedAt: 'old' }, { ...view({ id: 'b', name: 'B' }), updatedAt: 'old' }];
  const next = [view(), view({ id: 'b', name: 'B renamed' }), view({ id: 'c', name: 'C' })];
  const stamped = stampViews(next, previous, 'now');
  assert.deepEqual(stamped.map((v) => v.updatedAt), ['old', 'now', 'now']);
  assert.equal(previous[1].updatedAt, 'old', 'input is not mutated');
});

test('view store: missing file is an empty list; replace persists and reloads', async () => {
  const file = await tempFile();
  const store = await createViewStore(file, { logger: silentLogger, now: () => '2026-12-19T10:00:00.000Z' });
  assert.deepEqual(store.list(), []);

  const saved = await store.replace(validateViews({ views: [view()] }).value);
  assert.equal(saved[0].updatedAt, '2026-12-19T10:00:00.000Z');
  assert.deepEqual(store.list(), saved);

  const onDisk = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(onDisk.views[0].tiles[3].nvrId, 'ffffffff', 'unknown recorder ids are kept');

  const reloaded = await createViewStore(file, { logger: silentLogger });
  assert.deepEqual(reloaded.list(), saved);
});

test('view store: overlapping saves are applied in order', async () => {
  const store = await createViewStore(await tempFile(), { logger: silentLogger });
  const a = validateViews({ views: [view({ id: 'a', name: 'A' })] }).value;
  const b = validateViews({ views: [view({ id: 'b', name: 'B' })] }).value;
  await Promise.all([store.replace(a), store.replace(b)]);
  assert.deepEqual(store.list().map((v) => v.id), ['b']);
});

test('view store: a damaged file gives an empty list, a warning and a kept copy', async () => {
  for (const content of ['{not json', JSON.stringify({ views: [{ id: 'BAD' }] }), JSON.stringify({ nope: 1 })]) {
    const file = await tempFile();
    await writeFile(file, content);
    const warnings = [];
    const store = await createViewStore(file, { logger: { ...silentLogger, warn: (m) => warnings.push(m) } });
    assert.deepEqual(store.list(), [], content);
    assert.equal(warnings.length, 1, content);
    assert.match(warnings[0], /damaged/);
    assert.equal(await readFile(`${file}.bad`, 'utf8'), content, 'the unreadable file is kept aside');

    await store.replace(validateViews({ views: [view()] }).value);
    assert.equal(JSON.parse(await readFile(file, 'utf8')).views.length, 1, 'the next save replaces it');
  }
});

test('validateViews accepts the one-big-camera layout only on a 4-tile view', () => {
  // Arrange
  const wide = view({ focus: true });
  const wrong = view({ layout: 1, tiles: [tile(1)], focus: true });

  // Act
  const ok = validateViews({ views: [wide] });
  const bad = validateViews({ views: [wrong] });

  // Assert
  assert.equal(ok.ok, true);
  assert.equal(ok.value[0].focus, true);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.startsWith('views.0.focus')));
});

test('stampViews treats a layout-shape change as a change and keeps focus', () => {
  const before = stampViews([view()], [], '2026-01-01T00:00:00.000Z');
  const after = stampViews([view({ focus: true })], before, '2026-02-02T00:00:00.000Z');
  assert.equal(after[0].updatedAt, '2026-02-02T00:00:00.000Z');
  assert.equal(after[0].focus, true);
});

test('validateViews accepts a view with more cameras than its grid (shown on pages)', () => {
  const tiles = Array.from({ length: 27 }, (_, i) => tile(i + 1));
  const result = validateViews({ views: [view({ layout: 9, tiles })] });
  assert.ok(result.ok, JSON.stringify(result.errors));
  assert.equal(result.value[0].tiles.length, 27);
});

test('validateViews rejects a view of more than 256 cameras', () => {
  const tiles = Array.from({ length: 257 }, () => tile(1));
  const result = validateViews({ views: [view({ tiles })] });
  assert.equal(result.ok, false);
  assert.match(result.errors.join('\n'), /views\.0\.tiles/);
});

test('validateViews accepts preset and drawn layouts and checks them', () => {
  const drawn = { cols: 3, rows: 2, cells: [{ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 0, w: 1, h: 1 }, { x: 2, y: 1, w: 1, h: 1 }] };
  const custom = { cols: 4, rows: 2, cells: [{ x: 0, y: 0, w: 2, h: 2 }, { x: 2, y: 0, w: 2, h: 1 }, { x: 2, y: 1, w: 1, h: 1 }] };
  const ok = validateViews({ views: [
    view({ layout: 3, shape: drawn, tiles: [tile(1), null, null] }),
    view({ id: 'wide', layout: 3, shape: custom, tiles: [tile(1), null, null] }),
    view({ id: 'p', layout: 8, shape: '1+7', tiles: Array(8).fill(null) }),
  ] });
  assert.equal(ok.ok, true, JSON.stringify(ok.errors));
  assert.equal(ok.value[0].shape, '1+2', 'a drawn layout equal to a preset is stored as the preset');
  assert.deepEqual(ok.value[1].shape.cells[1], { x: 2, y: 0, w: 2, h: 1 });
  assert.ok(Object.isFrozen(ok.value[1].shape.cells));

  const overlap = { cols: 2, rows: 1, cells: [{ x: 0, y: 0, w: 2, h: 1 }, { x: 1, y: 0, w: 1, h: 1 }] };
  for (const [bad, where] of [
    [view({ layout: 2, shape: overlap, tiles: [null, null] }), 'views.0.shape'],
    [view({ layout: 4, shape: '1+3' }), null],
    [view({ layout: 5, shape: '1+3', tiles: Array(5).fill(null) }), 'views.0.shape'],
    [view({ layout: 3, shape: 'nope', tiles: [null, null, null] }), 'views.0.shape'],
    [view({ layout: 26, shape: '4', tiles: Array(26).fill(null) }), 'views.0.layout'],
  ]) {
    const result = validateViews({ views: [bad] });
    if (where === null) { assert.equal(result.ok, true); continue; }
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.startsWith(where)), result.errors.join(' | '));
  }
});

test('stampViews treats a changed drawn layout as a change', () => {
  const before = stampViews([view({ shape: '4' })], [], '2026-01-01T00:00:00.000Z');
  const same = stampViews([view({ shape: '4' })], before, '2026-02-02T00:00:00.000Z');
  const changed = stampViews([view({ shape: '1+3' })], before, '2026-02-02T00:00:00.000Z');
  assert.equal(same[0].updatedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(changed[0].updatedAt, '2026-02-02T00:00:00.000Z');
  assert.equal(changed[0].shape, '1+3');
});
